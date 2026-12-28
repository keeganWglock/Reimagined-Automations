import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../src/core/config.js";
import {
  ingestGroupSales,
  normalizeGroupPurchase,
  groupPurchaseLogPayload,
  groupSupporterPayload,
  type GroupPurchaseState,
} from "../src/features/groupPurchases.js";
import type { Sale } from "../src/commerce/roblox.js";
const createdAt = Date.parse("2026-12-27T12:00:00Z");
const raw: Sale = {
  idHash: "sale-a",
  created: new Date(createdAt).toISOString(),
  agent: { id: 12345, name: "RobloxBuyer", type: "User" },
  details: { id: 67890, name: "Police Shirt", type: "Asset" },
  currency: { amount: 70, type: "Robux" },
  isPending: true,
};
test("purchase logs use real group revenue and direct profile, shirt and game pass links", () => {
  const shirt = normalizeGroupPurchase(raw)!;
  const log = JSON.stringify(groupPurchaseLogPayload(shirt).components);
  assert.match(log, /https:\/\/www\.roblox\.com\/users\/12345\/profile/);
  assert.match(log, /https:\/\/www\.roblox\.com\/catalog\/67890/);
  assert.match(log, /Amount received:\*\* 70 R\$/);
  assert.match(log, /RobloxBuyer/);
  const pass = normalizeGroupPurchase({
    ...raw,
    details: { id: 13579, name: "VIP Pass", type: "GamePass" },
  })!;
  assert.equal(pass.itemUrl, "https://www.roblox.com/game-pass/13579");
  assert.match(
    JSON.stringify(groupSupporterPayload(pass).components),
    /VIP Pass/,
  );
  assert.equal(config.channels.purchaseLogs, "1585455593123221617");
  assert.equal(config.channels.payoutLogs, "1586685284546904155");
});
test("persisted sales are not duplicated on restart, and pending revenue transitions do not repost", () => {
  const state: GroupPurchaseState = {
    startedAt: createdAt - 1,
    scannedAt: createdAt,
    sales: {},
  };
  assert.equal(ingestGroupSales(state, [raw, raw]), 1);
  state.sales["sale-a"]!.logMessageId = "123";
  const restarted = JSON.parse(JSON.stringify(state)) as GroupPurchaseState;
  assert.equal(ingestGroupSales(restarted, [{ ...raw, isPending: false }]), 0);
  assert.equal(restarted.sales["sale-a"]!.logMessageId, "123");
  assert.equal(
    ingestGroupSales(restarted, [
      {
        ...raw,
        idHash: "old",
        created: new Date(createdAt - 100).toISOString(),
      },
    ]),
    0,
  );
  assert.equal(ingestGroupSales(restarted, [{ ...raw, idHash: "new" }]), 1);
});
test("malformed or non-user transactions are not posted", () => {
  assert.equal(
    normalizeGroupPurchase({ ...raw, agent: { id: "bad", type: "User" } }),
    undefined,
  );
  assert.equal(
    normalizeGroupPurchase({ ...raw, currency: { amount: -1, type: "Robux" } }),
    undefined,
  );
  assert.equal(
    normalizeGroupPurchase({ ...raw, agent: { id: 123, type: "Group" } }),
    undefined,
  );
  const safe = normalizeGroupPurchase({
    ...raw,
    details: {
      id: 10,
      name: "[fake](https://bad.example) @everyone",
      type: "Asset",
    },
  })!;
  assert.deepEqual(groupSupporterPayload(safe).allowedMentions, { parse: [] });
});
