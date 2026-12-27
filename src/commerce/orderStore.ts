/**
 * Purpose: Persistent order, status, and payment records.
 * Stability: High: serialized writes and durable reservations.
 * Data: data/serviceOrders.json (never commit customer records).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomInt } from "node:crypto";
import { projectPath } from "../core/state.js";
import { type ServiceName, type ServiceStatus } from "../core/serviceConfig.js";

export type Onboarding = {
  products: string;
  quantity: number;
  budget: number;
  description: string;
};
export type OrderPayment = {
  id: string;
  assetId: string;
  url: string;
  robloxId: string;
  price: number;
  charged: number;
  createdAt: string;
  expiresAt: string;
  closedAt?: string;
  transactionId?: string;
  messageId?: string;
  panelDisabled?: boolean;
  closureReviewMessageId?: string;
  state: "preparing" | "active" | "retired" | "paid" | "released";
};
export type ServiceOrder = Onboarding & {
  id: string;
  service: ServiceName;
  owner: string;
  ownerName: string;
  channelId?: string;
  threadId?: string;
  openingId?: string;
  readyMessageId?: string;
  designerMessageId?: string;
  completedMessageId?: string;
  designer?: string;
  designerName?: string;
  createdAt: number;
  confirmed: boolean;
  referenceReceived: boolean;
  status:
    | "creating"
    | "onboarding"
    | "ready"
    | "claimed"
    | "started"
    | "hold"
    | "payment"
    | "completed"
    | "closed";
  closure?: {
    closer: string;
    reason: string;
    closedAt: number;
    transcript?: string;
    referencesTranscript?: string;
    logMessageId?: string;
    dmSent?: boolean;
    dmFailed?: boolean;
  };
  payments: OrderPayment[];
  paidPaymentId?: string;
  paymentConfirmedMessageId?: string;
  completedAt?: number;
  logMessageId?: string;
};
export type OrderStore = {
  statuses: Record<ServiceName, ServiceStatus>;
  orders: Record<string, ServiceOrder>;
  panelId?: string;
};
const file = projectPath("data", "serviceOrders.json");
export async function loadOrders(): Promise<OrderStore> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as OrderStore;
    if (!raw.orders || !raw.statuses)
      throw new Error("Invalid service order data.");
    return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {
      statuses: {
        Liveries: "closed",
        Clothing: "closed",
        Graphics: "closed",
        Development: "closed",
      },
      orders: {},
    };
  }
}
export async function saveOrders(store: OrderStore): Promise<void> {
  await mkdir(projectPath("data"), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(store, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(`${file}.tmp`, file);
}
let queue: Promise<unknown> = Promise.resolve();
export function serialOrder<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}
export function newOrderId(store: OrderStore): string {
  if (Object.keys(store.orders).length >= 10000000)
    throw new Error("Order ID space exhausted.");
  let id: string;
  do {
    id = String(randomInt(10000000)).padStart(7, "0");
  } while (store.orders[id]);
  return id;
}
// Hold only active or unreconciled orders, not the entire shared pool.
export function orderShirtReserved(payment: OrderPayment): boolean {
  return (
    payment.state !== "released" &&
    !(payment.state === "paid" && payment.closedAt && payment.panelDisabled)
  );
}
export async function reservedOrderShirtIds(): Promise<Set<string>> {
  const store = await loadOrders();
  return new Set(
    Object.values(store.orders).flatMap((order) =>
      order.payments.filter(orderShirtReserved).map((p) => p.assetId),
    ),
  );
}
export async function usedOrderTransactionIds(): Promise<string[]> {
  const store = await loadOrders();
  return Object.values(store.orders).flatMap((order) =>
    order.payments.flatMap((p) => (p.transactionId ? [p.transactionId] : [])),
  );
}
