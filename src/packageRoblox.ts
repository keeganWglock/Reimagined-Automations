import { config } from "./config.js";
import { getDiscordVerification } from "./dock.js";

export function chargedPrice(price: number): number {
  return Math.ceil(price * 100 / 70);
}

export function shirtId(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !["www.roblox.com", "roblox.com"].includes(parsed.hostname)) return;
    return /^\/catalog\/(\d+)(?:\/|$)/.exec(parsed.pathname)?.[1];
  } catch { return; }
}

async function request(url: string, body?: unknown): Promise<Response> {
  const cookie = process.env.ROBLOX_SECURITY_COOKIE?.trim();
  if (!cookie) throw new Error("Roblox checkout is not configured.");
  const headers: Record<string, string> = { Cookie: `.ROBLOSECURITY=${cookie}` };
  if (body) headers["Content-Type"] = "application/json";
  const send = () => fetch(url, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, redirect: "error", signal: AbortSignal.timeout(12000) });
  let response = await send();
  const csrf = response.headers.get("x-csrf-token");
  if (body && response.status === 403 && csrf) {
    headers["x-csrf-token"] = csrf;
    response = await send();
  }
  if (!response.ok) throw new Error(`Roblox request failed (${response.status}).`);
  return response;
}

export async function linkedRobloxId(discordId: string): Promise<string> {
  const account = await getDiscordVerification(discordId, config.guildId);
  if (!account.linked || !account.robloxId) throw new Error("Verify your Roblox account before purchasing.");
  return String(account.robloxId);
}

type ShirtDetails = { Creator?: { Id?: number; CreatorType?: string }; AssetTypeId?: number; IsForSale?: boolean; PriceInRobux?: number };

async function getShirt(assetId: string): Promise<ShirtDetails> {
  if (!/^\d+$/.test(assetId)) throw new Error("Invalid payment shirt ID.");
  const response = await fetch(`https://economy.roblox.com/v2/assets/${assetId}/details`, { signal: AbortSignal.timeout(12000), cache: "no-store" });
  if (!response.ok) throw new Error("Unable to check the payment shirt.");
  const asset = await response.json() as ShirtDetails;
  if (String(asset.Creator?.Id) !== config.packages.robloxGroupId || asset.Creator?.CreatorType !== "Group" || ![2, 11].includes(asset.AssetTypeId ?? 0)) throw new Error("Payment shirt must be classic clothing owned by the configured group.");
  return asset;
}

export async function updateShirtPrice(assetId: string, price: number): Promise<void> {
  const asset = await getShirt(assetId);
  const priceConfiguration = { priceInRobux: price };
  if (asset.IsForSale) await request(`https://itemconfiguration.roblox.com/v1/assets/${assetId}/update-price`, { priceConfiguration });
  else await request(`https://itemconfiguration.roblox.com/v1/assets/${assetId}/release`, { saleStatus: "OnSale", priceConfiguration });
  const check = await getShirt(assetId);
  if (!check.IsForSale || check.PriceInRobux !== price) throw new Error("Roblox has not confirmed the updated shirt price. Contact management before purchasing.");
}

export async function closeShirt(assetId: string): Promise<void> {
  const asset = await getShirt(assetId);
  if (!asset.IsForSale) return;
  await request(`https://itemconfiguration.roblox.com/v1/assets/${assetId}/release`, { saleStatus: "OffSale", priceConfiguration: { priceInRobux: 0 } });
  if ((await getShirt(assetId)).IsForSale) throw new Error("Roblox has not confirmed that the payment shirt is off sale.");
}

type Sale = { id?: number | string; idHash?: string; created?: string; agent?: { id?: number | string; type?: string }; details?: { id?: number | string }; currency?: { amount?: number; type?: string }; isPending?: boolean };

export async function findSale(options: { assetId: string; robloxId: string; amount: number; start: string; end: string; used: Set<string> }): Promise<string | undefined> {
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ transactionType: "Sale", limit: "100", sortOrder: "Desc", cursor });
    const response = await request(`https://economy.roblox.com/v2/groups/${config.packages.robloxGroupId}/transactions?${params}`);
    const result = await response.json() as { data?: Sale[]; nextPageCursor?: string };
    if (!Array.isArray(result.data)) throw new Error("Invalid Roblox sales response.");
    for (const sale of result.data) {
      const id = sale.idHash || (sale.id != null ? String(sale.id) : "");
      const time = Date.parse(sale.created ?? "");
      if (!id || options.used.has(id) || !Number.isFinite(time)) continue;
      if (time >= Date.parse(options.start) && time <= Date.parse(options.end) && String(sale.agent?.id) === options.robloxId && sale.agent?.type === "User" && String(sale.details?.id) === options.assetId && sale.currency?.type === "Robux" && sale.currency.amount === Math.floor(options.amount * 70 / 100)) return id;
    }
    if (!result.nextPageCursor || result.data.some(sale => Date.parse(sale.created ?? "") < Date.parse(options.start))) return;
    cursor = result.nextPageCursor;
  }
  throw new Error("Roblox sales history exceeded the verification page limit. Checkout remains reserved.");
}

export async function getGroupFunds(): Promise<number> {
  const response = await request(`https://economy.roblox.com/v1/groups/${config.packages.robloxGroupId}/currency`);
  const data = await response.json() as { robux?: number };
  if (typeof data.robux !== "number" || !Number.isSafeInteger(data.robux) || data.robux < 0) {
    throw new Error("Roblox returned an invalid group balance.");
  }
  return data.robux;
}
