/** Durable payout ledger. Sales are imported once from saved log records, not Discord messages. */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { projectPath } from "../core/state.js";
import { loadOrders } from "./orderStore.js";
import { listPackagePayoutSales } from "./packages.js";

export type PayoutSale = { key: string; designer: string; amount: number };
export type PayoutAccount = {
  designer: string;
  robloxId: string;
  username: string;
};
export type PayoutBalance = {
  designer: string;
  outstanding: number;
  outstandingCount: number;
  completed: number;
  completedCount: number;
};
export type SettlementMember = PayoutAccount & {
  amount: number;
  count: number;
};
export type PayoutAudit = {
  id: string;
  actor: string;
  createdAt: number;
  messageId?: string;
} & (
  | {
      kind: "add" | "remove";
      designer: string;
      amount: number;
      reason: string;
      before: number;
      after: number;
    }
  | {
      kind: "settle";
      batchId: string;
      members: SettlementMember[];
      total: number;
    }
);
export type PayoutBatch = {
  id: string;
  actor: string;
  createdAt: number;
  members: SettlementMember[];
  total: number;
};
export type PayoutLedger = {
  version: 1;
  sales: Record<string, PayoutSale>;
  audits: PayoutAudit[];
  timeline: string[];
  pendingBatch?: PayoutBatch;
};
export const emptyLedger = (): PayoutLedger => ({
  version: 1,
  sales: {},
  audits: [],
  timeline: [],
});
const validId = (id: string) => /^\d{17,20}$/.test(id);
const validAmount = (amount: number) =>
  Number.isSafeInteger(amount) && amount > 0;
export function importSales(
  ledger: PayoutLedger,
  sales: PayoutSale[],
): boolean {
  let changed = false;
  for (const sale of sales) {
    if (
      !/^(package|order):[a-zA-Z0-9_-]+$/.test(sale.key) ||
      !validId(sale.designer) ||
      !validAmount(sale.amount)
    )
      continue;
    const previous = ledger.sales[sale.key];
    if (previous) {
      if (
        previous.designer !== sale.designer ||
        previous.amount !== sale.amount
      )
        throw new Error(
          `Recorded payout source ${sale.key} changed. Staff reconciliation is required.`,
        );
      continue;
    }
    ledger.sales[sale.key] = { ...sale };
    ledger.timeline.push(`sale:${sale.key}`);
    changed = true;
  }
  return changed;
}

// Each earning or manual addition is an outstanding item. Deductions consume oldest items first.
export function balances(ledger: PayoutLedger): PayoutBalance[] {
  const rows = new Map<
    string,
    { lots: number[]; completed: number; completedCount: number }
  >();
  const row = (id: string) => {
    let value = rows.get(id);
    if (!value) {
      value = { lots: [], completed: 0, completedCount: 0 };
      rows.set(id, value);
    }
    return value;
  };
  const consume = (id: string, amount: number) => {
    const r = row(id);
    for (let i = 0; i < r.lots.length && amount > 0; i++) {
      const deduction = Math.min(r.lots[i]!, amount);
      r.lots[i] = r.lots[i]! - deduction;
      amount -= deduction;
    }
    if (amount)
      throw new Error(
        "Payout ledger contains an overdrawn account. Restore or reconcile the ledger.",
      );
    r.lots = r.lots.filter(Boolean);
  };
  // Replay in insertion order so a future sale never absorbs an older deduction.
  const audits = new Map(ledger.audits.map((a) => [a.id, a]));
  for (const item of ledger.timeline) {
    if (item.startsWith("sale:")) {
      const sale = ledger.sales[item.slice(5)];
      if (!sale) throw new Error("Missing payout sale entry.");
      row(sale.designer).lots.push(sale.amount);
      continue;
    }
    const audit = audits.get(item.slice(6));
    if (!audit || !item.startsWith("audit:"))
      throw new Error("Missing payout audit entry.");
    if (audit.kind === "add") row(audit.designer).lots.push(audit.amount);
    else if (audit.kind === "remove") consume(audit.designer, audit.amount);
    else if (audit.kind === "settle") {
      for (const member of audit.members) {
        consume(member.designer, member.amount);
        const r = row(member.designer);
        r.completed += member.amount;
        r.completedCount++;
      }
    }
  }
  return [...rows]
    .map(([designer, value]) => ({
      designer,
      outstanding: value.lots.reduce((a, b) => a + b, 0),
      outstandingCount: value.lots.length,
      completed: value.completed,
      completedCount: value.completedCount,
    }))
    .sort((a, b) => a.designer.localeCompare(b.designer));
}
export function balanceFor(
  ledger: PayoutLedger,
  designer: string,
): PayoutBalance {
  return (
    balances(ledger).find((r) => r.designer === designer) ?? {
      designer,
      outstanding: 0,
      outstandingCount: 0,
      completed: 0,
      completedCount: 0,
    }
  );
}
export function payoutRevision(ledger: PayoutLedger): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        Object.values(ledger.sales).sort((a, b) => a.key.localeCompare(b.key)),
        ledger.audits.map(({ messageId: _messageId, ...audit }) => audit),
        ledger.timeline,
      ]),
    )
    .digest("hex");
}
export function adjustPayout(
  ledger: PayoutLedger,
  input: {
    id: string;
    actor: string;
    designer: string;
    kind: "add" | "remove";
    amount: number;
    reason: string;
    createdAt: number;
  },
): PayoutAudit {
  if (ledger.pendingBatch)
    throw new Error(
      "An exported payout batch is awaiting settlement. Finish that batch before adjusting balances.",
    );
  const existing = ledger.audits.find((a) => a.id === input.id);
  if (existing) throw new Error("This adjustment was already recorded.");
  if (
    !validId(input.designer) ||
    !validId(input.actor) ||
    !validAmount(input.amount) ||
    !input.reason.trim() ||
    input.reason.length > 300
  )
    throw new Error("Invalid payout adjustment.");
  const before = balanceFor(ledger, input.designer).outstanding;
  const after = before + (input.kind === "add" ? input.amount : -input.amount);
  if (!Number.isSafeInteger(after) || after < 0)
    throw new Error("Cannot remove more than the outstanding payout balance.");
  const audit: PayoutAudit = {
    ...input,
    reason: input.reason.trim(),
    before,
    after,
  };
  ledger.audits.push(audit);
  ledger.timeline.push(`audit:${audit.id}`);
  return audit;
}
/** Freeze an exact list before exporting; future sales remain outstanding after settlement. */
export function preparePayoutBatch(
  ledger: PayoutLedger,
  input: {
    id: string;
    actor: string;
    revision: string;
    accounts: PayoutAccount[];
    createdAt: number;
  },
): PayoutBatch {
  if (ledger.pendingBatch)
    throw new Error(
      "A payout batch is already open. Run /payout view to review it.",
    );
  if (!validId(input.actor) || !validId(input.id))
    throw new Error("Invalid payout batch.");
  if (payoutRevision(ledger) !== input.revision)
    throw new Error(
      "Payouts changed since this view. Run /payout view again before exporting.",
    );
  const pending = balances(ledger).filter((b) => b.outstanding > 0);
  if (!pending.length) throw new Error("There are no outstanding payouts.");
  if (
    input.accounts.length !== pending.length ||
    new Set(input.accounts.map((a) => a.designer)).size !== pending.length ||
    new Set(input.accounts.map((a) => a.robloxId)).size !== pending.length
  )
    throw new Error(
      "Payout accounts are missing or duplicated. Review the linked accounts first.",
    );
  const members = pending.map((b) => {
    const account = input.accounts.find((a) => a.designer === b.designer);
    if (
      !account ||
      !/^[1-9]\d{0,19}$/.test(account.robloxId) ||
      !/^[A-Za-z0-9_]{3,20}$/.test(account.username) ||
      !validAmount(b.outstanding)
    )
      throw new Error(
        "A verified Roblox account is unavailable. No batch was created.",
      );
    return { ...account, amount: b.outstanding, count: b.outstandingCount };
  });
  const total = members.reduce((a, b) => a + b.amount, 0);
  if (!validAmount(total)) throw new Error("Invalid batch total.");
  const batch = {
    id: input.id,
    actor: input.actor,
    createdAt: input.createdAt,
    members,
    total,
  };
  ledger.pendingBatch = batch;
  return batch;
}
/** Exact format accepted by Creator Dashboard. No usernames or untrusted text in the CSV. */
export function payoutCsv(batch: PayoutBatch): string {
  if (
    !batch.members.length ||
    new Set(batch.members.map((m) => m.robloxId)).size !==
      batch.members.length ||
    batch.members.some(
      (m) => !/^[1-9]\d{0,19}$/.test(m.robloxId) || !validAmount(m.amount),
    ) ||
    batch.members.reduce((sum, m) => sum + m.amount, 0) !== batch.total
  )
    throw new Error("Invalid payout batch; no CSV was generated.");
  return (
    [
      "userId,payoutInRobux",
      ...batch.members.map((m) => `${m.robloxId},${m.amount}`),
    ].join("\r\n") + "\r\n"
  );
}
export function settlePayouts(
  ledger: PayoutLedger,
  input: { id: string; actor: string; batchId: string; createdAt: number },
): PayoutAudit {
  const batch = ledger.pendingBatch;
  if (
    !batch ||
    batch.id !== input.batchId ||
    !validId(input.actor) ||
    ledger.audits.some((a) => a.id === input.id)
  )
    throw new Error("This settlement is invalid or already recorded.");
  payoutCsv(batch);
  for (const member of batch.members)
    if (balanceFor(ledger, member.designer).outstanding < member.amount)
      throw new Error(
        "Payout balance changed unexpectedly. Reconcile this batch before settling.",
      );
  const audit: PayoutAudit = {
    id: input.id,
    actor: input.actor,
    createdAt: input.createdAt,
    kind: "settle",
    batchId: batch.id,
    members: batch.members,
    total: batch.total,
  };
  ledger.audits.push(audit);
  ledger.timeline.push(`audit:${audit.id}`);
  delete ledger.pendingBatch;
  return audit;
}
export function cancelPayoutBatch(ledger: PayoutLedger, batchId: string): void {
  if (ledger.pendingBatch?.id !== batchId)
    throw new Error("This payout batch is no longer active.");
  delete ledger.pendingBatch;
}

const file = projectPath("data", "payouts.json");
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}
async function load(): Promise<PayoutLedger> {
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as PayoutLedger;
    if (
      data.version !== 1 ||
      !data.sales ||
      !Array.isArray(data.audits) ||
      !Array.isArray(data.timeline) ||
      data.timeline.length !==
        Object.keys(data.sales).length + data.audits.length ||
      new Set(data.timeline).size !== data.timeline.length
    )
      throw new Error(
        "Invalid payout ledger. Restore payouts.json before proceeding.",
      );
    return data;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyLedger();
    throw e;
  }
}
async function save(ledger: PayoutLedger) {
  await mkdir(projectPath("data"), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(ledger, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(`${file}.tmp`, file);
}
export async function listOrderPayoutSales(): Promise<PayoutSale[]> {
  const store = await loadOrders();
  return Object.values(store.orders).flatMap((order) => {
    if (
      !order.logMessageId ||
      !order.designer ||
      !(
        order.status === "completed" ||
        (order.status === "closed" && order.completedAt)
      )
    )
      return [];
    const payment = order.payments.find((p) => p.id === order.paidPaymentId);
    if (
      !payment?.transactionId ||
      payment.state !== "paid" ||
      !validAmount(payment.charged)
    )
      return [];
    return [
      {
        key: `order:${order.id}`,
        designer: order.designer,
        amount: Math.round(
          (Math.floor((payment.charged * 70) / 100) * 90) / 100,
        ),
      },
    ];
  });
}
export function withPayoutLedger<T>(
  operation: (ledger: PayoutLedger) => T,
  sync = true,
): Promise<T> {
  return serial(async () => {
    const ledger = await load();
    if (sync)
      importSales(ledger, [
        ...(await listPackagePayoutSales()),
        ...(await listOrderPayoutSales()),
      ]);
    const result = operation(ledger);
    await save(ledger);
    return result;
  });
}
