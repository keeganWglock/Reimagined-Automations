/** Group-sale notifications share the checkout sales gate; never grant purchases or payouts. */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  TextDisplayBuilder,
  type Client,
} from "discord.js";
import { appendFooter, footerFile } from "../core/branding.js";
import { config } from "../core/config.js";
import { projectPath } from "../core/state.js";
import { emojiMention } from "../core/emojis.js";
import { readGroupSalesPage, type Sale } from "../commerce/roblox.js";
import { packageOwnsGroupSale } from "../commerce/packages.js";

const intervalMs = 5 * 60_000;
const overlapMs = 60 * 60_000;
const maxPages = 10;
const file = projectPath("data", "groupPurchases.json");
const noMentions = { parse: [] as [] };

export type GroupPurchase = {
  id: string;
  buyerId: string;
  buyerName: string;
  assetId: string;
  itemName: string;
  itemType: string;
  itemUrl?: string;
  amount: number;
  createdAt: number;
  logMessageId?: string;
  supporterMessageId?: string;
  packageSupporter?: boolean;
};
export type GroupPurchaseState = {
  startedAt: number;
  scannedAt: number;
  sales: Record<string, GroupPurchase>;
};
const numericId = (v: unknown) =>
  typeof v === "string" && /^[1-9]\d{0,19}$/.test(v)
    ? v
    : typeof v === "number" && Number.isSafeInteger(v) && v > 0
      ? String(v)
      : undefined;
const cleanLabel = (s: string) =>
  s
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160)
    .replace(/[\\*_~`|<>\[\]()]/g, "\\$&")
    .replace(/@/g, "@\u200b");

export function normalizeGroupPurchase(sale: Sale): GroupPurchase | undefined {
  const id = sale.idHash || numericId(sale.id);
  const buyerId = numericId(sale.agent?.id);
  const assetId = numericId(sale.details?.id);
  const amount = sale.currency?.amount;
  const createdAt = Date.parse(sale.created ?? "");
  if (
    !id ||
    typeof id !== "string" ||
    id.length > 200 ||
    !buyerId ||
    !assetId ||
    sale.agent?.type !== "User" ||
    sale.currency?.type !== "Robux" ||
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    amount < 0 ||
    !Number.isFinite(createdAt)
  )
    return;
  const buyerName =
    typeof sale.agent.name === "string" &&
    /^[A-Za-z0-9_]{3,20}$/.test(sale.agent.name)
      ? sale.agent.name
      : `User ${buyerId}`;
  const itemType = sale.details?.type ?? "Unknown";
  const itemName =
    typeof sale.details?.name === "string" && sale.details.name.trim()
      ? sale.details.name
      : `Item ${assetId}`;
  const placeId = numericId(sale.details?.place?.placeId);
  const itemUrl =
    itemType === "GamePass"
      ? `https://www.roblox.com/game-pass/${assetId}`
      : itemType === "Asset"
        ? `https://www.roblox.com/catalog/${assetId}`
        : itemType === "DeveloperProduct" && placeId
          ? `https://www.roblox.com/games/${placeId}`
          : undefined;
  return {
    id,
    buyerId,
    buyerName,
    assetId,
    itemName,
    itemType,
    ...(itemUrl ? { itemUrl } : {}),
    amount,
    createdAt,
  };
}

/** Keep every sale ID once, including pending revenue; do not reannounce when funds clear. */
export function ingestGroupSales(
  state: GroupPurchaseState,
  sales: Sale[],
): number {
  let count = 0;
  for (const raw of sales) {
    const sale = normalizeGroupPurchase(raw);
    if (
      !sale ||
      sale.createdAt < state.startedAt ||
      Object.hasOwn(state.sales, sale.id)
    )
      continue;
    // Avoid special object keys even for malformed upstream IDs.
    Object.defineProperty(state.sales, sale.id, {
      value: sale,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    count++;
  }
  return count;
}

const profile = (sale: GroupPurchase) =>
  `[${cleanLabel(sale.buyerName)}](https://www.roblox.com/users/${sale.buyerId}/profile)`;
const item = (sale: GroupPurchase) =>
  sale.itemUrl
    ? `[${cleanLabel(sale.itemName)}](${sale.itemUrl})`
    : cleanLabel(sale.itemName);
const amount = (sale: GroupPurchase) =>
  `${sale.amount.toLocaleString("en-US")} R$`;
function container(title: string, body: string) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    allowedMentions: noMentions,
    components: [
      appendFooter(new ContainerBuilder()
        .clearAccentColor()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(`## ${title}`),
          new TextDisplayBuilder().setContent(body),
        )),
    ],
    files: [footerFile()],
  };
}
export function groupPurchaseLogPayload(sale: GroupPurchase) {
  return container(
    "Purchase Log",
    `**Buyer:** ${profile(sale)} (\`${sale.buyerId}\`)\n**Amount received:** ${amount(sale)}\n**Item:** ${item(sale)}`,
  );
}
export function groupSupporterPayload(sale: GroupPurchase, emoji = "🎉") {
  const messages = [
    `A big thank you to ${profile(sale)} for purchasing **${item(sale)}**! We appreciate your support for Reimagined Designs.`,
    `Thanks to ${profile(sale)} for picking up **${item(sale)}**! Your support helps our community grow.`,
    `Shoutout to ${profile(sale)} for purchasing **${item(sale)}**. Thank you for supporting Reimagined Designs!`,
  ];
  const variant =
    createHash("sha256").update(sale.id).digest()[0]! % messages.length;
  return container(`${emoji} Thank you for your purchase!`, messages[variant]!);
}

async function save(state: GroupPurchaseState) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(state, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(`${file}.tmp`, file);
}
async function load(): Promise<GroupPurchaseState> {
  try {
    const state = JSON.parse(
      await readFile(file, "utf8"),
    ) as GroupPurchaseState;
    if (
      !Number.isFinite(state.startedAt) ||
      !Number.isFinite(state.scannedAt) ||
      !state.sales ||
      typeof state.sales !== "object" ||
      Array.isArray(state.sales)
    )
      throw new Error("Invalid group purchase ledger.");
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const now = Date.now();
    const state = { startedAt: now, scannedAt: now, sales: {} };
    await save(state);
    return state;
  }
}
async function channelFor(client: Client, id: string) {
  const channel = await client.channels.fetch(id);
  if (
    !channel ||
    (channel.type !== ChannelType.GuildText &&
      channel.type !== ChannelType.GuildAnnouncement) ||
    channel.guildId !== config.guildId
  )
    throw new Error(`Group purchase channel ${id} unavailable.`);
  return channel;
}
const nonce = (kind: string, id: string) =>
  createHash("sha256").update(`${kind}:${id}`).digest("hex").slice(0, 25);

async function scan(state: GroupPurchaseState) {
  const start = Date.now();
  const cutoff = Math.max(state.startedAt, state.scannedAt - overlapMs);
  let cursor = "";
  for (let page = 0; page < maxPages; page++) {
    const result = await readGroupSalesPage(cursor);
    ingestGroupSales(
      state,
      result.data.filter((s) => Date.parse(s.created ?? "") >= cutoff),
    );
    await save(state); // retain discoveries if a later page is rate limited
    if (
      !result.nextPageCursor ||
      result.data.some((s) => Date.parse(s.created ?? "") < cutoff)
    ) {
      state.scannedAt = start;
      await save(state);
      return;
    }
    cursor = result.nextPageCursor;
  }
  console.warn(
    "Group purchase history exceeded scan limit; scan watermark retained.",
  );
}
async function deliver(client: Client, state: GroupPurchaseState) {
  const pending = Object.values(state.sales)
    .filter(
      (s) => !s.logMessageId || (!s.supporterMessageId && !s.packageSupporter),
    )
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const sale of pending.slice(0, 100)) {
    if (!sale.logMessageId) {
      try {
        const channel = await channelFor(client, config.channels.purchaseLogs);
        const message = await channel.send({
          ...groupPurchaseLogPayload(sale),
          nonce: nonce("log", sale.id),
          enforceNonce: true,
        });
        sale.logMessageId = message.id;
        await save(state);
      } catch {
        console.warn("Group purchase log pending; check channel permissions.");
      }
    }
    if (!sale.supporterMessageId && !sale.packageSupporter) {
      try {
        // The package system sends its own named announcement after verified delivery.
        if (await packageOwnsGroupSale(sale)) {
          sale.packageSupporter = true;
          await save(state);
          continue;
        }
        const channel = await channelFor(client, config.channels.supporters);
        const celebration = channel.guild.emojis.cache.find(
          (e) => e.name === "celebration" && e.available !== false,
        );
        const emoji = celebration
          ? emojiMention({ id: celebration.id, name: "celebration" })
          : undefined;
        const message = await channel.send({
          ...groupSupporterPayload(sale, emoji),
          nonce: nonce("supporter", sale.id),
          enforceNonce: true,
        });
        sale.supporterMessageId = message.id;
        await save(state);
      } catch {
        console.warn("Group purchase supporter announcement pending.");
      }
    }
  }
}
let running = false;
let started = false;
export function startGroupPurchaseMonitor(client: Client): void {
  if (started) return;
  started = true;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const state = await load();
      try {
        await scan(state);
      } catch {
        console.warn("Group purchase scan deferred; see Roblox diagnostics.");
      }
      await deliver(client, state);
    } catch {
      console.error(
        "Group purchase monitor could not load or persist its ledger.",
      );
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void sweep(), intervalMs);
  timer.unref();
  void sweep();
}
