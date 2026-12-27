/**
 * Purpose: Coordinate the shared Roblox rotation pool across package and service checkouts.
 * Stability: High: both systems must reserve durably before repricing.
 * A single running bot instance is required; the lock is process-local.
 */
import { shirtId } from "./roblox.js";

let queue: Promise<unknown> = Promise.resolve();
export function withShirtReservation<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}
export function packageShirtReserved(order: { status?: string; shirtClosed?: boolean }): boolean {
  return (
    ["paid", "sending", "pending-review", "preparing", "awaiting-payment", "retired"].includes(
      order.status ?? "",
    ) ||
    (order.status !== "cancelled" && order.shirtClosed !== true)
  );
}

/** Select unique configured URLs that are not held by either checkout store. */
export function freeRotationShirts(
  urls: readonly string[],
  reserved: ReadonlySet<string>,
): string[] {
  const unique = new Map<string, string>();
  for (const url of urls) {
    const id = shirtId(url);
    if (id && !reserved.has(id) && !unique.has(id)) unique.set(id, url);
  }
  return [...unique.values()];
}
