/**
 * Purpose: Calls Roblox APIs for payment shirts, sales, verification links, and group funds.
 * Edit: Edit API calls and validation here; credentials are read from environment.
 * Stability: High: external payment integration.
 * Data: Roblox group sales and shirt assets; cookie read from integrations/robloxCookie.ts.
 * Debug: Check HTTP status and assetId; never log request headers or the cookie.
 */
import { config } from "../core/config.js";
import { debugEvent } from "../core/debug.js";
import { DockApiError, getDiscordVerification } from "../integrations/dock.js";
import {
  getRobloxCookie,
  noteRobloxCookieSuccess,
  reportRobloxCookieFailure,
} from "../integrations/robloxCookie.js";

// An on-sale payment shirt and its package listing must never be cheaper than this.
export const minimumPackagePrice = 30;

/** Calculate the Roblox shirt price needed for a target net amount. */
export function chargedPrice(price: number): number {
  if (!Number.isSafeInteger(price) || price < minimumPackagePrice) {
    throw new Error(`Package price must be at least ${minimumPackagePrice} Robux.`);
  }
  return Math.max(minimumPackagePrice, Math.ceil((price * 100) / 70));
}

/** Extract a Roblox shirt asset ID from a supplied URL. */
export function shirtId(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !["www.roblox.com", "roblox.com"].includes(parsed.hostname))
      return;
    return /^\/catalog\/(\d+)(?:\/|$)/.exec(parsed.pathname)?.[1];
  } catch {
    return;
  }
}

/** Send a Roblox API request with the configured authentication. */
async function request(url: string, body?: unknown): Promise<Response> {
  const phase = url.includes("/update-price")
    ? "update_price"
    : url.includes("/release")
      ? "sale_status"
      : url.includes("/transactions")
        ? "group_sales"
        : url.includes("/currency")
          ? "group_balance"
          : "other";
  const started = Date.now();
  let cookie: string | undefined;
  try {
    cookie = await getRobloxCookie();
  } catch {
    debugEvent("roblox", "cookie_unavailable", { phase });
    await reportRobloxCookieFailure();
    throw new Error("The Roblox cookie could not be loaded. The owner has been notified.");
  }
  if (!cookie) {
    debugEvent("roblox", "cookie_missing", { phase });
    await reportRobloxCookieFailure();
    throw new Error("Roblox checkout is not configured. The owner has been notified.");
  }
  const headers: Record<string, string> = { Cookie: `.ROBLOSECURITY=${cookie}` };
  if (body) headers["Content-Type"] = "application/json";
  const send = () =>
    fetch(url, {
      method: body ? "POST" : "GET",
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
  let response: Response;
  try {
    response = await send();
  } catch {
    debugEvent("roblox", "request_failed", {
      phase,
      reasonCode: "NETWORK",
      durationMs: Date.now() - started,
    });
    await reportRobloxCookieFailure();
    throw new Error("Roblox could not be reached. The owner has been notified.");
  }
  const csrf = response.headers.get("x-csrf-token");
  if (body && response.status === 403 && csrf) {
    debugEvent("roblox", "csrf_retry", { phase, httpStatus: response.status });
    headers["x-csrf-token"] = csrf;
    try {
      response = await send();
    } catch {
      debugEvent("roblox", "request_failed", {
        phase,
        reasonCode: "CSRF_RETRY",
        durationMs: Date.now() - started,
      });
      await reportRobloxCookieFailure();
      throw new Error(
        "Roblox could not be reached after CSRF validation. The owner has been notified.",
      );
    }
  }
  if (!response.ok) {
    debugEvent("roblox", "request_failed", {
      phase,
      httpStatus: response.status,
      durationMs: Date.now() - started,
    });
    await reportRobloxCookieFailure();
    throw new Error(
      `Roblox request failed (HTTP ${response.status}). The owner has been notified.`,
    );
  }
  noteRobloxCookieSuccess();
  debugEvent("roblox", "request_succeeded", {
    phase,
    httpStatus: response.status,
    durationMs: Date.now() - started,
  });
  return response;
}

/** Return the currently linked Dock account, or undefined if Dock has no link. */
export async function dockLinkedRobloxId(discordId: string): Promise<string | undefined> {
  try {
    const account = await getDiscordVerification(discordId, config.guildId);
    return account.linked && account.robloxId ? String(account.robloxId) : undefined;
  } catch (error) {
    if (error instanceof DockApiError && (error.status === 404 || error.code === "LINK_NOT_FOUND"))
      return undefined;
    throw error;
  }
}

/** Resolve a Discord user to their verified Roblox account ID. */
export async function linkedRobloxId(discordId: string): Promise<string> {
  const accountId = await dockLinkedRobloxId(discordId);
  if (!accountId) throw new Error("Verify your Roblox account before purchasing.");
  return accountId;
}

/** Look up the current username for the account shown in the checkout confirmation. */
export async function robloxUsername(robloxId: string): Promise<string | undefined> {
  const response = await fetch(`https://users.roblox.com/v1/users/${robloxId}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok)
    throw new Error("Unable to confirm your Roblox username right now. Try again shortly.");
  const data = (await response.json()) as { name?: string };
  if (!data.name || !/^[A-Za-z0-9_]{3,20}$/.test(data.name)) return undefined;
  return data.name;
}

type ShirtDetails = {
  Creator?: { Id?: number; CreatorTargetId?: number; CreatorType?: string };
  AssetTypeId?: number;
  IsForSale?: boolean;
  PriceInRobux?: number;
};

/** Check the group target, not Roblox's separate creator record ID. */
export function isPaymentGroupShirt(asset: ShirtDetails): boolean {
  return (
    String(asset.Creator?.CreatorTargetId) === config.packages.paymentGroupId &&
    asset.Creator?.CreatorType === "Group" &&
    [2, 11].includes(asset.AssetTypeId ?? 0)
  );
}

/** Read shirt ownership, sale status, and price before payment changes. */
async function getShirt(assetId: string): Promise<ShirtDetails> {
  if (!/^\d+$/.test(assetId)) throw new Error("Invalid payment shirt ID.");
  const response = await fetch(`https://economy.roblox.com/v2/assets/${assetId}/details`, {
    signal: AbortSignal.timeout(12000),
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Unable to check the payment shirt.");
  const asset = (await response.json()) as ShirtDetails;
  if (!isPaymentGroupShirt(asset))
    throw new Error(
      "Payment shirt must be classic clothing owned by the configured payment group.",
    );
  return asset;
}

/** Change a payment shirt price after validating its ownership and state. */
export async function updateShirtPrice(assetId: string, price: number): Promise<void> {
  if (!Number.isSafeInteger(price) || price < minimumPackagePrice) {
    throw new Error(`Payment shirts cannot be priced below ${minimumPackagePrice} Robux.`);
  }
  const asset = await getShirt(assetId);
  const priceConfiguration = { priceInRobux: price };
  if (asset.IsForSale)
    await request(`https://itemconfiguration.roblox.com/v1/assets/${assetId}/update-price`, {
      priceConfiguration,
    });
  else
    await request(`https://itemconfiguration.roblox.com/v1/assets/${assetId}/release`, {
      saleStatus: "OnSale",
      priceConfiguration,
    });
  const check = await getShirt(assetId);
  if (!check.IsForSale || check.PriceInRobux !== price)
    throw new Error(
      "Roblox has not confirmed the updated shirt price. Contact management before purchasing.",
    );
}

/** Take a payment shirt off sale after checkout. */
export async function closeShirt(assetId: string): Promise<void> {
  const asset = await getShirt(assetId);
  if (!asset.IsForSale) return;
  await request(`https://itemconfiguration.roblox.com/v1/assets/${assetId}/release`, {
    saleStatus: "OffSale",
    priceConfiguration: { priceInRobux: 0 },
  });
  if ((await getShirt(assetId)).IsForSale)
    throw new Error("Roblox has not confirmed that the payment shirt is off sale.");
}

type Sale = {
  id?: number | string;
  idHash?: string;
  created?: string;
  agent?: { id?: number | string; type?: string };
  details?: { id?: number | string };
  currency?: { amount?: number; type?: string };
  isPending?: boolean;
};

/** Find one matching Roblox sale that has not been used by another order. */
export async function findSale(options: {
  assetId: string;
  robloxId: string;
  amount: number;
  start: string;
  end: string;
  used: Set<string>;
}): Promise<string | undefined> {
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({
      transactionType: "Sale",
      limit: "100",
      sortOrder: "Desc",
      cursor,
    });
    const response = await request(
      `https://economy.roblox.com/v2/groups/${config.packages.paymentGroupId}/transactions?${params}`,
    );
    const result = (await response.json()) as { data?: Sale[]; nextPageCursor?: string };
    if (!Array.isArray(result.data)) throw new Error("Invalid Roblox sales response.");
    for (const sale of result.data) {
      const id = sale.idHash || (sale.id != null ? String(sale.id) : "");
      const time = Date.parse(sale.created ?? "");
      if (!id || options.used.has(id) || !Number.isFinite(time)) continue;
      if (
        time >= Date.parse(options.start) &&
        time <= Date.parse(options.end) &&
        String(sale.agent?.id) === options.robloxId &&
        sale.agent?.type === "User" &&
        String(sale.details?.id) === options.assetId &&
        sale.currency?.type === "Robux" &&
        sale.currency.amount === Math.floor((options.amount * 70) / 100)
      )
        return id;
    }
    if (
      !result.nextPageCursor ||
      result.data.some((sale) => Date.parse(sale.created ?? "") < Date.parse(options.start))
    )
      return;
    cursor = result.nextPageCursor;
  }
  throw new Error(
    "Roblox sales history exceeded the verification page limit. Checkout remains reserved.",
  );
}

/** Read the current Roblox group balance. */
export async function getGroupFunds(): Promise<number> {
  const response = await request(
    `https://economy.roblox.com/v1/groups/${config.packages.robloxGroupId}/currency`,
  );
  const data = (await response.json()) as { robux?: number };
  if (typeof data.robux !== "number" || !Number.isSafeInteger(data.robux) || data.robux < 0) {
    throw new Error("Roblox returned an invalid group balance.");
  }
  return data.robux;
}
