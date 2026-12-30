/** Shared reservation, verified transaction and cleanup for marketplace purchases. */
import { randomBytes, randomInt } from "node:crypto";
import { config } from "../core/config.js";
import {
  freeRotationShirts,
  packageShirtReserved,
  withShirtReservation,
} from "./paymentPool.js";
import {
  loadOrders,
  reservedOrderShirtIds,
  usedOrderTransactionIds,
} from "./orderStore.js";
import { marketPackagePayments } from "./packages.js";
import {
  closeShirt,
  findSale,
  linkedRobloxId,
  shirtId,
  updateShirtPrice,
} from "./roblox.js";
import {
  loadMarket,
  marketLock,
  products,
  saveMarket,
  type MarketCheckout,
  type MarketState,
  type Product,
} from "./marketplaceStore.js";
const HOUR = 3600000,
  GRACE = 24 * HOUR;
export const marketId = () => randomBytes(10).toString("hex");
export function marketplaceCharge(product: Product) {
  return products[product].price;
}
export function activeCheckout(p: MarketCheckout) {
  return p.status === "preparing" || p.status === "awaiting";
}
export function availableMarketEntitlement(
  s: MarketState,
  owner: string,
  product: Product,
) {
  return s.entitlements.find(
    (e) => e.owner === owner && e.product === product && !e.usedBy,
  );
}
export async function prepareMarketPayment(owner: string, product: Product) {
  if (!config.marketplace.paymentsEnabled)
    throw Error("Marketplace payments are currently disabled.");
  const robloxId = await linkedRobloxId(owner);
  return marketLock(() =>
    withShirtReservation(async () => {
      const s = await loadMarket();
      s.checkouts ??= [];
      if (availableMarketEntitlement(s, owner, product))
        throw Error(
          "You already have an unclaimed purchase of this product. Use Claim first.",
        );
      let p = s.checkouts.find(
        (p) => p.owner === owner && p.product === product && activeCheckout(p),
      );
      if (p) {
        if (p.robloxId !== robloxId)
          throw Error(
            "Your verified account changed. Contact support to recover this checkout.",
          );
        if (p.expiresAt <= Date.now())
          throw Error(
            "This checkout expired. Use Claim to check the previous payment.",
          );
        if (p.status === "awaiting") return p;
        if (await verifyMarketPayment(s, p))
          throw Error("Your payment was found. Use Claim to redeem it.");
      } else {
        // Reconcile a retired checkout for this product before creating another charge.
        for (const previous of s.checkouts.filter(
          (x) =>
            x.owner === owner &&
            x.product === product &&
            x.status === "retired",
        ))
          if (await verifyMarketPayment(s, previous))
            throw Error(
              "Your earlier payment was found. Use Claim to redeem it.",
            );
        const blocked = await reservedOrderShirtIds();
        for (const old of await marketPackagePayments())
          if (
            old.assetId &&
            (packageShirtReserved(old) ||
              (old.robloxId === robloxId && !!old.transactionId))
          )
            blocked.add(old.assetId);
        for (const order of Object.values((await loadOrders()).orders))
          for (const old of order.payments)
            if (old.robloxId === robloxId && old.transactionId)
              blocked.add(old.assetId);
        for (const old of s.checkouts)
          if (
            (old.robloxId === robloxId &&
              (!!old.transactionId || old.ownedByBuyer)) ||
            (old.status !== "released" &&
              !(old.status === "paid" && old.closedAt))
          )
            blocked.add(old.assetId);
        const candidates = freeRotationShirts(
          config.packages.paymentShirtUrls,
          blocked,
        );
        if (!candidates.length)
          throw Error(
            "No unused payment shirts are available. Contact support or try again later.",
          );
        const url = candidates[randomInt(candidates.length)]!,
          assetId = shirtId(url)!;
        const now = Date.now();
        p = {
          id: marketId(),
          owner,
          product,
          robloxId,
          assetId,
          url,
          amount: marketplaceCharge(product),
          createdAt: now,
          expiresAt: now + HOUR,
          status: "preparing",
        };
        s.checkouts.push(p);
        await saveMarket(s);
      }
      await updateShirtPrice(p.assetId, p.amount);
      p.status = "awaiting";
      await saveMarket(s);
      return p;
    }),
  );
}
/** Caller holds marketLock. Save payment and entitlement together before closing shirt. */
export async function verifyMarketPayment(s: MarketState, p: MarketCheckout) {
  if (p.status === "paid") return true;
  if (p.status === "released") return false;
  const used = new Set([
    ...(await usedOrderTransactionIds()),
    ...(await marketPackagePayments()).flatMap((x) =>
      x.transactionId ? [x.transactionId] : [],
    ),
    ...(s.checkouts ?? []).flatMap((x) =>
      x.transactionId ? [x.transactionId] : [],
    ),
  ]);
  const transaction = await findSale({
    assetId: p.assetId,
    robloxId: p.robloxId,
    amount: p.amount,
    start: new Date(p.createdAt).toISOString(),
    end: new Date(p.closedAt ?? Date.now()).toISOString(),
    used,
  });
  if (!transaction) return false;
  p.transactionId = transaction;
  p.status = "paid";
  if (!s.entitlements.some((e) => e.id === p.id))
    s.entitlements.push({
      id: p.id,
      owner: p.owner,
      product: p.product,
      reference: transaction,
      issuedBy: "Roblox",
      issuedAt: Date.now(),
    });
  await saveMarket(s);
  return true;
}
export async function closeMarketPayment(s: MarketState, p: MarketCheckout) {
  if (p.closedAt) return;
  await closeShirt(p.assetId);
  p.closedAt = Date.now();
  if (p.status !== "paid") p.status = "retired";
  await saveMarket(s);
}
export async function reconcileMarketPayment(owner: string, id: string) {
  return marketLock(() =>
    withShirtReservation(async () => {
      const s = await loadMarket(),
        p = s.checkouts?.find((x) => x.id === id && x.owner === owner);
      if (!p) throw Error("Checkout not found.");
      if (p.status === "released")
        throw Error("This payment was released. Contact support if you paid.");
      if (p.status !== "paid" && p.expiresAt <= Date.now() && !p.closedAt)
        await closeMarketPayment(s, p);
      const paid = await verifyMarketPayment(s, p);
      if (paid && !p.closedAt)
        try {
          await closeMarketPayment(s, p);
        } catch (e) {
          console.warn("Marketplace paid shirt remains reserved", e);
        }
      return { paid, p };
    }),
  );
}
/** Expired payments are closed, reconciled and quarantined for a full grace window. */
export async function sweepMarketPayments() {
  return marketLock(() =>
    withShirtReservation(async () => {
      const s = await loadMarket();
      const now = Date.now();
      for (const p of s.checkouts ?? []) {
        try {
          if (p.status === "paid") {
            if (!p.closedAt) await closeMarketPayment(s, p);
            continue;
          }
          if (activeCheckout(p) && p.expiresAt <= now)
            await closeMarketPayment(s, p);
          if (p.status === "retired" && p.closedAt) {
            if (await verifyMarketPayment(s, p)) continue;
            if (now - p.closedAt >= GRACE) {
              p.status = "released";
              await saveMarket(s);
            }
          }
        } catch (e) {
          console.warn("Marketplace reconciliation deferred", e);
          break;
        }
      }
    }),
  );
}

/** Buyer reports owning an assigned shirt. Never release it immediately or discard a sale. */
export async function swapMarketPayment(owner: string, id: string) {
  const retired = await marketLock(() =>
    withShirtReservation(async () => {
      const s = await loadMarket(),
        p = s.checkouts?.find((x) => x.id === id && x.owner === owner);
      if (!p || !activeCheckout(p))
        throw Error(
          "This checkout is not available for swapping. Use Claim to recover it.",
        );
      if (await verifyMarketPayment(s, p)) return { paid: true as const, p };
      p.ownedByBuyer = true;
      await saveMarket(s);
      await closeMarketPayment(s, p);
      if (await verifyMarketPayment(s, p)) return { paid: true as const, p };
      return { paid: false as const, p };
    }),
  );
  if (retired.paid) return retired;
  return {
    paid: false as const,
    p: await prepareMarketPayment(owner, retired.p.product),
  };
}
