/**
 * Purpose: Calls Roblox APIs for payment shirts, sales, verification links, and group funds.
 * Edit: Edit API calls and validation here; credentials are read from environment.
 * Stability: High: external payment integration.
 * Data: Roblox group sales and shirt assets; cookie read from integrations/robloxCookie.ts.
 * Debug: Check HTTP status and assetId; never log request headers or the cookie.
 */
import { config } from "../core/config.js";
import { fetchGroupSales, salesPageSize } from "../integrations/robloxSales.js";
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
    throw new Error(
      `Package price must be at least ${minimumPackagePrice} Robux.`,
    );
  }
  return Math.max(minimumPackagePrice, Math.ceil((price * 100) / 70));
}

/** Extract a Roblox shirt asset ID from a supplied URL. */
export function shirtId(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== "https:" ||
      !["www.roblox.com", "roblox.com"].includes(parsed.hostname)
    )
      return;
    return /^\/catalog\/(\d+)(?:\/|$)/.exec(parsed.pathname)?.[1];
  } catch {
    return;
  }
}

/** Send a Roblox API request with the configured authentication. */
class RobloxRequestError extends Error {
  constructor(
    readonly status: number,
    readonly phase: string,
    readonly apiCode?: number,
  ) {
    super(
      status === 429
        ? "RateLimited, too many requests, try again in 5 minutes. Thank you for your patience and cooperation."
        : `Roblox request failed (HTTP ${status}, ${phase}${apiCode === undefined ? "" : `, API code ${apiCode}`}).`,
    );
  }
}

async function request(
  url: string,
  body?: unknown,
  method = body ? "POST" : "GET",
  assetId?: string,
): Promise<Response> {
  const phase = url.includes("/collectibles/")
    ? "collectible_configuration"
    : url.includes("/update-price")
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
    throw new Error(
      "The Roblox cookie could not be loaded. The owner has been notified.",
    );
  }
  if (!cookie) {
    debugEvent("roblox", "cookie_missing", { phase });
    await reportRobloxCookieFailure();
    throw new Error(
      "Roblox checkout is not configured. The owner has been notified.",
    );
  }
  const activeCookie = cookie;
  const headers: Record<string, string> = {
    Cookie: `.ROBLOSECURITY=${cookie}`,
  };
  if (body) headers["Content-Type"] = "application/json";
  const send = () =>
    phase === "group_sales"
      ? fetchGroupSales(url, activeCookie)
      : fetch(url, {
          method,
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
    throw new Error(
      "Roblox could not be reached. The owner has been notified.",
    );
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
    const result = (await response.json().catch(() => undefined)) as
      { errors?: { code?: unknown }[] } | undefined;
    const rawCode = result?.errors?.[0]?.code;
    const apiCode =
      typeof rawCode === "number" && Number.isSafeInteger(rawCode)
        ? rawCode
        : undefined;
    // A missing endpoint or unavailable asset is not proof that the cookie expired.
    if (response.status === 401 || response.status === 403)
      await reportRobloxCookieFailure();
    console.warn(
      `Roblox ${phase}${assetId ? ` asset ${assetId}` : ""}: HTTP ${response.status}${apiCode === undefined ? "" : `, API code ${apiCode}`}`,
    );
    throw new RobloxRequestError(response.status, phase, apiCode);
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
export async function dockLinkedRobloxId(
  discordId: string,
): Promise<string | undefined> {
  try {
    const account = await getDiscordVerification(discordId, config.guildId);
    return account.linked && account.robloxId
      ? String(account.robloxId)
      : undefined;
  } catch (error) {
    if (
      error instanceof DockApiError &&
      (error.status === 404 || error.code === "LINK_NOT_FOUND")
    )
      return undefined;
    throw error;
  }
}

/** Resolve a Discord user to their verified Roblox account ID. */
export async function linkedRobloxId(discordId: string): Promise<string> {
  const accountId = await dockLinkedRobloxId(discordId);
  if (!accountId)
    throw new Error("Verify your Roblox account before purchasing.");
  return accountId;
}

/** Look up the current username for the account shown in the checkout confirmation. */
export async function robloxUsername(
  robloxId: string,
): Promise<string | undefined> {
  const response = await fetch(
    `https://users.roblox.com/v1/users/${robloxId}`,
    {
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!response.ok)
    throw new Error(
      "Unable to confirm your Roblox username right now. Try again shortly.",
    );
  const data = (await response.json()) as { name?: string };
  if (!data.name || !/^[A-Za-z0-9_]{3,20}$/.test(data.name)) return undefined;
  return data.name;
}

type ShirtDetails = {
  Creator?: { Id?: number; CreatorTargetId?: number; CreatorType?: string };
  AssetTypeId?: number;
  IsForSale?: boolean;
  PriceInRobux?: number;
  CollectibleItemId?: string | null;
  CollectiblesItemDetails?: { IsLimited?: boolean; IsForSale?: boolean };
  IsLimited?: boolean;
  IsLimitedUnique?: boolean;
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
  const response = await fetch(
    `https://economy.roblox.com/v2/assets/${assetId}/details`,
    {
      signal: AbortSignal.timeout(12000),
      cache: "no-store",
    },
  );
  if (!response.ok)
    throw new Error(
      `Unable to check payment shirt ${assetId} (HTTP ${response.status}).`,
    );
  const asset = (await response.json()) as ShirtDetails;
  if (!isPaymentGroupShirt(asset))
    throw new Error(
      "Payment shirt must be classic clothing owned by the configured payment group.",
    );
  if (
    asset.IsLimited ||
    asset.IsLimitedUnique ||
    asset.CollectiblesItemDetails?.IsLimited
  )
    throw new Error("Limited items cannot be used as rotation shirts.");
  if (typeof asset.IsForSale !== "boolean")
    throw new Error("Roblox did not return the shirt's sale status.");
  return asset;
}

function collectibleId(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    ) &&
    !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(value)
    ? value
    : undefined;
}

async function catalogCollectibleId(
  assetId: string,
): Promise<string | undefined> {
  const response = await fetch(
    `https://catalog.roblox.com/v1/catalog/items/${assetId}/details?itemType=Asset`,
    {
      signal: AbortSignal.timeout(12000),
      cache: "no-store",
      redirect: "error",
    },
  );
  if (!response.ok)
    throw new Error(
      `Unable to look up collectible for shirt ${assetId} (HTTP ${response.status}).`,
    );
  const item = (await response.json()) as {
    id?: number | string;
    collectibleItemId?: string;
    creatorTargetId?: number | string;
    creatorType?: string;
    itemRestrictions?: string[];
  };
  if (
    String(item.id) !== assetId ||
    String(item.creatorTargetId) !== config.packages.paymentGroupId ||
    item.creatorType !== "Group" ||
    item.itemRestrictions?.some((r) => /limited/i.test(r))
  )
    throw new Error(
      "Catalog lookup did not confirm a non-limited payment-group shirt.",
    );
  return collectibleId(item.collectibleItemId);
}

async function configureShirt(
  assetId: string,
  asset: ShirtDetails,
  price?: number,
): Promise<void> {
  let id = collectibleId(asset.CollectibleItemId);
  if (!id) {
    try {
      if (price !== undefined && asset.IsForSale)
        await request(
          `https://itemconfiguration.roblox.com/v1/assets/${assetId}/update-price`,
          { priceConfiguration: { priceInRobux: price } },
          "POST",
          assetId,
        );
      else
        await request(
          `https://itemconfiguration.roblox.com/v1/assets/${assetId}/release`,
          {
            saleStatus: price === undefined ? "OffSale" : "OnSale",
            priceConfiguration: { priceInRobux: price ?? 0 },
          },
          "POST",
          assetId,
        );
      return;
    } catch (error) {
      if (
        !(error instanceof RobloxRequestError) ||
        (error.status !== 404 && error.apiCode !== 37)
      )
        throw error;
      id = await catalogCollectibleId(assetId);
      if (!id)
        throw new Error(
          `Roblox legacy configuration is unavailable for shirt ${assetId} and no published collectible ID was found. Check the shirt in Creator Hub.`,
        );
    }
  }
  // Published non-limited classic clothing requires a complete configuration
  // request. Keep payment items non-resellable and disable regional discounts
  // so the amount a customer pays matches the recorded payment.
  const currentPrice = asset.PriceInRobux;
  const configuredPrice = price ?? currentPrice;
  if (
    typeof configuredPrice !== "number" ||
    !Number.isSafeInteger(configuredPrice) ||
    configuredPrice <= 0
  )
    throw new Error(
      `Cannot safely configure shirt ${assetId}: Roblox did not return a valid existing price.`,
    );
  await request(
    `https://itemconfiguration.roblox.com/v1/collectibles/${id}`,
    {
      saleStatus: price === undefined ? 1 : 0,
      priceInRobux: configuredPrice,
      priceOffset: 0,
      isFree: false,
      optOutFromRegionalPricing: true,
      quantityLimitPerUser: 0,
      resaleRestriction: 2,
      saleLocationConfiguration: { places: [], saleLocationType: 1 },
    },
    "PATCH",
    assetId,
  );
}

/** Change a payment shirt price after validating its ownership and state. */
export async function updateShirtPrice(
  assetId: string,
  price: number,
): Promise<void> {
  if (!Number.isSafeInteger(price) || price < minimumPackagePrice) {
    throw new Error(
      `Payment shirts cannot be priced below ${minimumPackagePrice} Robux.`,
    );
  }
  const asset = await getShirt(assetId);
  if (
    asset.IsForSale &&
    asset.PriceInRobux === price &&
    !collectibleId(asset.CollectibleItemId)
  )
    return;
  await configureShirt(assetId, asset, price);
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
  await configureShirt(assetId, asset);
  if ((await getShirt(assetId)).IsForSale)
    throw new Error(
      "Roblox has not confirmed that the payment shirt is off sale.",
    );
}

export type Sale = {
  id?: number | string;
  idHash?: string;
  created?: string;
  agent?: { id?: number | string; type?: string; name?: string };
  details?: {
    id?: number | string;
    name?: string;
    type?: string;
    place?: { placeId?: number | string };
  };
  currency?: { amount?: number; type?: string };
  isPending?: boolean;
};

/** Read a page through the same rate-limited queue used by checkout. */
export async function readGroupSalesPage(
  cursor = "",
): Promise<{ data: Sale[]; nextPageCursor?: string }> {
  const params = new URLSearchParams({
    transactionType: "Sale",
    limit: salesPageSize,
    sortOrder: "Desc",
    ...(cursor ? { cursor } : {}),
  });
  const response = await request(
    `https://economy.roblox.com/v2/groups/${config.packages.robloxGroupId}/transactions?${params}`,
  );
  const result = (await response.json()) as {
    data?: Sale[];
    nextPageCursor?: string;
  };
  if (!Array.isArray(result.data))
    throw new Error("Invalid Roblox sales response.");
  return {
    data: result.data,
    ...(result.nextPageCursor ? { nextPageCursor: result.nextPageCursor } : {}),
  };
}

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
      limit: salesPageSize,
      sortOrder: "Desc",
      ...(cursor ? { cursor } : {}),
    });
    const response = await request(
      `https://economy.roblox.com/v2/groups/${config.packages.paymentGroupId}/transactions?${params}`,
    );
    const result = (await response.json()) as {
      data?: Sale[];
      nextPageCursor?: string;
    };
    if (!Array.isArray(result.data))
      throw new Error("Invalid Roblox sales response.");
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
      result.data.some(
        (sale) => Date.parse(sale.created ?? "") < Date.parse(options.start),
      )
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
  if (
    typeof data.robux !== "number" ||
    !Number.isSafeInteger(data.robux) ||
    data.robux < 0
  ) {
    throw new Error("Roblox returned an invalid group balance.");
  }
  return data.robux;
}

/** Pending group Robux from the revenue summary, not estimated from sales. */
export async function getGroupPendingFunds(): Promise<number> {
  const response = await request(
    `https://economy.roblox.com/v1/groups/${config.packages.robloxGroupId}/revenue/summary/Month`,
  );
  const data = (await response.json()) as { pendingRobux?: number };
  if (
    typeof data.pendingRobux !== "number" ||
    !Number.isSafeInteger(data.pendingRobux) ||
    data.pendingRobux < 0
  )
    throw new Error("Roblox returned an invalid pending balance.");
  return data.pendingRobux;
}
