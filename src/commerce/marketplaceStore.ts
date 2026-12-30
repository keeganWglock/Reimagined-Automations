/** Marketplace state is deliberately independent of order/package/payment ledgers. */
import { mkdir, readFile, rename, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { projectPath } from "../core/state.js";
export const products = {
  none: { name: "No Ping Advertisement", price: 75 },
  here: { name: "Here Ping Advertisement", price: 115 },
  everyone: { name: "Everyone Ping Advertisement", price: 150 },
  giveaway: { name: "Sponsored Giveaway", price: 300 },
  plus: { name: "Reimagined+", price: 350 },
  priority: { name: "Priority Postage", price: 250 },
  instant: { name: "Instant Postage", price: 450 },
  channel: { name: "Paid Channel", price: 850 },
} as const;
export type Product = keyof typeof products;
export type Postage = "standard" | "priority" | "instant";
export type Ping = "none" | "here" | "everyone";
export type Entitlement = {
  id: string;
  owner: string;
  product: Product;
  reference: string;
  issuedBy: string;
  issuedAt: number;
  usedBy?: string;
  logged?: boolean;
};
export type Submission = {
  id: string;
  owner: string;
  product: "none" | "here" | "everyone" | "giveaway" | "channel";
  postage: Postage;
  createdAt: number;
  name: string;
  invite: string;
  icon?: string;
  description?: string;
  prize?: string;
  duration?: string;
  channelName?: string;
  targetChannel?: string;
  channelId?: string;
  postedAt?: number;
  messageId?: string;
  endsAt?: number;
  expiresAt?: number;
  entries: string[];
  winner?: string;
  ended?: boolean;
  state: "draft" | "queued" | "posting" | "posted" | "review" | "expired";
  giveawayId?: string;
  parentId?: string;
  manual?: boolean;
  entriesDirty?: boolean;
  endNotified?: boolean;
  ping?: Ping;
  scheduled?: boolean;
};
export type MarketCheckout = {
  id: string;
  owner: string;
  product: Product;
  robloxId: string;
  assetId: string;
  url: string;
  amount: number;
  createdAt: number;
  expiresAt: number;
  status: "preparing" | "awaiting" | "retired" | "paid" | "released";
  closedAt?: number;
  transactionId?: string;
  logMessageId?: string;
  ownedByBuyer?: boolean;
};
export type MarketState = {
  version: 1;
  panelId?: string;
  entitlements: Entitlement[];
  submissions: Submission[];
  checkouts?: MarketCheckout[];
  lastScheduledAt?: number;
  nextScheduledAt?: number;
};
export async function reservedMarketShirts() {
  return new Set(
    ((await loadMarket()).checkouts ?? [])
      .filter(
        (p) => p.status !== "released" && !(p.status === "paid" && p.closedAt),
      )
      .map((p) => p.assetId),
  );
}
export async function usedMarketTransactions() {
  return ((await loadMarket()).checkouts ?? []).flatMap((p) =>
    p.transactionId ? [p.transactionId] : [],
  );
}
export function reserveMarketSlot(s: MarketState, now = Date.now()) {
  if (
    s.submissions.some(
      (x) =>
        x.state === "queued" &&
        x.postage !== "instant" &&
        x.product !== "channel" &&
        !x.targetChannel,
    )
  ) {
    s.nextScheduledAt ??= nextSlot(now, s.lastScheduledAt);
  } else delete s.nextScheduledAt;
}
export function finishScheduledSlot(s: MarketState, now = Date.now()) {
  s.lastScheduledAt = now;
  delete s.nextScheduledAt;
  reserveMarketSlot(s, now);
}

const file = projectPath("data", "marketplace.json");
let chain: Promise<unknown> = Promise.resolve();
export function marketLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}
export async function loadMarket(): Promise<MarketState> {
  try {
    const s = JSON.parse(await readFile(file, "utf8")) as MarketState;
    if (
      s.version !== 1 ||
      !Array.isArray(s.entitlements) ||
      !Array.isArray(s.submissions) ||
      (s.checkouts !== undefined && !Array.isArray(s.checkouts))
    )
      throw Error("Invalid marketplace ledger");
    return s;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      const marker = await stat(file + ".initialized").catch((err) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
      });
      if (marker)
        throw Error(
          "Marketplace ledger missing. Restore marketplace.json before accepting payments.",
        );
      return { version: 1, entitlements: [], submissions: [] };
    }
    throw e;
  }
}
export async function saveMarket(s: MarketState) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file + ".tmp", JSON.stringify(s, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(file + ".tmp", file);
  await writeFile(file + ".initialized", "1\n", { mode: 0o600 });
}
const eastern = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
function parts(ms: number) {
  const p = Object.fromEntries(
    eastern.formatToParts(ms).map((x) => [x.type, Number(x.value)]),
  );
  return {
    year: p.year!,
    month: p.month!,
    day: p.day!,
    hour: p.hour!,
    minute: p.minute!,
    second: p.second!,
  };
}
/** Resolve an Eastern wall clock time, including EST/EDT. 18:00 is never ambiguous. */
function easternTime(
  y: number,
  m: number,
  d: number,
  h = 18,
  min = 0,
  sec = 0,
) {
  const wall = Date.UTC(y, m - 1, d, h, min, sec);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const p = parts(guess);
    guess +=
      wall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  }
  return guess;
}
export function addEasternDays(ms: number, days: number) {
  const p = parts(ms),
    d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return easternTime(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}
export function nextSlot(now: number, last?: number) {
  const p = parts(now);
  let next = easternTime(p.year, p.month, p.day);
  if (next < now) next = addEasternDays(next, 1);
  if (last !== undefined) next = Math.max(next, addEasternDays(last, 2));
  return next;
}
export function scheduledQueue(s: MarketState, now = Date.now()) {
  const jobs = s.submissions
    .filter(
      (x) =>
        x.state === "queued" &&
        x.postage !== "instant" &&
        x.product !== "channel" &&
        !x.targetChannel,
    )
    .sort(
      (a, b) =>
        Number(b.postage === "priority") - Number(a.postage === "priority") ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    );
  let next = s.nextScheduledAt ?? nextSlot(now, s.lastScheduledAt);
  return jobs.map((job) => {
    const at = next;
    next = addEasternDays(next, 2);
    return { job, at };
  });
}
export function estimateSlot(
  s: MarketState,
  postage: Postage,
  now = Date.now(),
) {
  if (postage === "instant") return { position: 0, at: now };
  const job: Submission = {
    id: "~estimate",
    owner: "",
    product: "none",
    postage,
    createdAt: now,
    name: "",
    invite: "",
    entries: [],
    state: "queued",
  };
  const q = scheduledQueue({ ...s, submissions: [...s.submissions, job] }, now);
  const index = q.findIndex((x) => x.job === job);
  return { position: index + 1, at: q[index]!.at };
}
export function giveawayEnd(start: number, duration: string) {
  const match = /^([1-9]\d{0,2})([dhwm])$/i.exec(duration.trim());
  if (!match) throw Error("Use a duration such as 1d, 1w, 1m or 12h.");
  const n = Number(match[1]),
    u = match[2]!.toLowerCase();
  if (
    (u === "m" && n > 12) ||
    (u === "w" && n > 52) ||
    (u === "d" && n > 365) ||
    (u === "h" && n > 8760)
  )
    throw Error("Duration cannot exceed one year.");
  if (u === "h") return start + n * 3600000;
  const p = parts(start);
  if (u === "m") {
    const month = new Date(Date.UTC(p.year, p.month - 1 + n, 1));
    const last = new Date(
      Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0),
    ).getUTCDate();
    return easternTime(
      month.getUTCFullYear(),
      month.getUTCMonth() + 1,
      Math.min(p.day, last),
      p.hour,
      p.minute,
      p.second,
    );
  }
  const d = new Date(
    Date.UTC(p.year, p.month - 1, p.day + n * (u === "w" ? 7 : 1)),
  );
  return easternTime(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    p.hour,
    p.minute,
    p.second,
  );
}
/** A claim and optional postage are consumed in the same durable write. */
export function consumeEntitlement(
  s: MarketState,
  id: string,
  owner: string,
  job: Submission,
  postageId?: string,
) {
  const e = s.entitlements.find(
    (e) => e.id === id && e.owner === owner && !e.usedBy,
  );
  if (!e || e.product !== job.product)
    throw Error("This entitlement is not available.");
  const p = postageId
    ? s.entitlements.find(
        (x) =>
          x.id === postageId &&
          x.owner === owner &&
          !x.usedBy &&
          x.product === job.postage,
      )
    : undefined;
  if (
    job.product !== "channel" &&
    job.postage !== "standard" &&
    (!p || p === e)
  )
    throw Error("Postage entitlement unavailable.");
  if (s.submissions.some((x) => x.id === job.id))
    throw Error("Duplicate submission.");
  e.usedBy = job.id;
  if (p && job.product !== "channel") p.usedBy = job.id;
  s.submissions.push(job);
  reserveMarketSlot(s, job.createdAt);
}
