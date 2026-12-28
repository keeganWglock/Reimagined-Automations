import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/core/config.js";
import {
  emptyLedger,
  importSales,
  balanceFor,
  adjustPayout,
  preparePayoutBatch,
  payoutCsv,
  payoutRevision,
  settlePayouts,
  cancelPayoutBatch,
} from "../src/commerce/payoutStore.js";
import {
  payoutInfoPayload,
  canManagePayout,
  payoutCommands,
  batchPayload,
  auditPayload,
} from "../src/features/payouts.js";
const staff = "123456789012345678",
  first = "123456789012345679",
  second = "123456789012345680";
const accounts = [
  { designer: first, robloxId: "12345", username: "Designer_1" },
  { designer: second, robloxId: "67890", username: "Packer_2" },
];
const sales = [
  { key: "order:1234567", designer: first, amount: 450 },
  { key: "package:foo", designer: second, amount: 595 },
];
const setup = () => {
  const l = emptyLedger();
  importSales(l, sales);
  return l;
};
const prepare = (l: ReturnType<typeof setup>, id = "123456789012345681") =>
  preparePayoutBatch(l, {
    id,
    actor: staff,
    revision: payoutRevision(l),
    accounts,
    createdAt: 1000,
  });
test("saved sales are imported once and manual deductions cannot overdraw", () => {
  const l = setup();
  assert.equal(importSales(l, sales), false);
  assert.equal(balanceFor(l, first).outstanding, 450);
  assert.throws(() => importSales(l, [{ ...sales[0]!, amount: 1 }]), /changed/);
  adjustPayout(l, {
    id: "1",
    actor: staff,
    designer: first,
    kind: "add",
    amount: 50,
    reason: "Bonus",
    createdAt: 1000,
  });
  adjustPayout(l, {
    id: "2",
    actor: staff,
    designer: first,
    kind: "remove",
    amount: 100,
    reason: "Correction",
    createdAt: 1001,
  });
  assert.equal(balanceFor(l, first).outstanding, 400);
  assert.throws(
    () =>
      adjustPayout(l, {
        id: "3",
        actor: staff,
        designer: first,
        kind: "remove",
        amount: 401,
        reason: "Too much",
        createdAt: 1002,
      }),
    /Cannot remove/,
  );
});
test("bulk payout uses exact Roblox CSV headers, persists snapshot, and preserves newly earned amounts", () => {
  let l = setup();
  const b = prepare(l);
  assert.equal(
    payoutCsv(b),
    "userId,payoutInRobux\r\n12345,450\r\n67890,595\r\n",
  );
  l = JSON.parse(JSON.stringify(l));
  assert.equal(l.pendingBatch?.id, b.id);
  assert.throws(() => prepare(l), /already open/);
  assert.throws(
    () =>
      adjustPayout(l, {
        id: "4",
        actor: staff,
        designer: first,
        kind: "remove",
        amount: 1,
        reason: "Correction",
        createdAt: 1000,
      }),
    /awaiting settlement/,
  );
  importSales(l, [{ key: "order:new", designer: first, amount: 90 }]);
  const a = settlePayouts(l, {
    id: "5",
    actor: staff,
    batchId: b.id,
    createdAt: 2000,
  });
  assert.equal(a.kind, "settle");
  assert.equal(balanceFor(l, first).outstanding, 90);
  assert.equal(balanceFor(l, first).completed, 450);
  assert.equal(balanceFor(l, second).outstanding, 0);
  assert.throws(
    () =>
      settlePayouts(l, {
        id: "6",
        actor: staff,
        batchId: b.id,
        createdAt: 2001,
      }),
    /already recorded/,
  );
  assert.match(JSON.stringify(auditPayload(a)), /Payouts Recorded/);
});
test("stale views and duplicate Roblox recipients cannot create a payout CSV", () => {
  const l = setup();
  const revision = payoutRevision(l);
  importSales(l, [{ key: "order:new", designer: first, amount: 90 }]);
  assert.throws(
    () =>
      preparePayoutBatch(l, {
        id: "123456789012345681",
        actor: staff,
        revision,
        accounts,
        createdAt: 1000,
      }),
    /changed/,
  );
  assert.throws(
    () =>
      preparePayoutBatch(l, {
        id: "123456789012345681",
        actor: staff,
        revision: payoutRevision(l),
        accounts: [
          accounts[0]!,
          { ...accounts[1]!, robloxId: accounts[0]!.robloxId },
        ],
        createdAt: 1000,
      }),
    /duplicated/,
  );
  assert.equal(l.pendingBatch, undefined);
});
test("cancelling an unpaid batch never changes any balances", () => {
  const l = setup();
  const b = prepare(l);
  cancelPayoutBatch(l, b.id);
  assert.equal(balanceFor(l, first).outstanding, 450);
  assert.equal(balanceFor(l, first).completed, 0);
  assert.throws(
    () =>
      settlePayouts(l, {
        id: "7",
        actor: staff,
        batchId: b.id,
        createdAt: 2000,
      }),
    /already recorded/,
  );
});
test("payout commands and components use executive permission checks and explicit manual confirmation", () => {
  assert.deepEqual(
    payoutCommands[0]!.options!.map((o) => o.name),
    ["me", "view", "add", "remove"],
  );
  const member = (role: string) =>
    ({ member: { roles: [role] } }) as Parameters<typeof canManagePayout>[0];
  assert.equal(canManagePayout(member(config.roles.executivesBoard)), true);
  assert.equal(canManagePayout(member(config.roles.executive)), false);
  assert.match(
    JSON.stringify(payoutInfoPayload(balanceFor(setup(), first), true)),
    /Outstanding Payouts/,
  );
  const payload = batchPayload(prepare(setup()));
  assert.match(JSON.stringify(payload.components), /Paid Out All/);
  assert.match(
    JSON.stringify(payload.components),
    /Do not pay this batch twice/,
  );
  assert.ok(!("files" in payload));
});

test("funds display uses available and pending Roblox balances, not estimates", async (t) => {
  const prior = process.env.ROBLOX_COOKIE;
  process.env.ROBLOX_COOKIE = "test-cookie-only-not-a-real-secret";
  t.after(() => {
    if (prior === undefined) delete process.env.ROBLOX_COOKIE;
    else process.env.ROBLOX_COOKIE = prior;
  });
  let pendingAvailable = true;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/currency")) return Response.json({ robux: 750 });
    if (url.endsWith("/revenue/summary/Month"))
      return pendingAvailable
        ? Response.json({ pendingRobux: 1200 })
        : Response.json({ errors: [{ code: 0 }] }, { status: 429 });
    throw new Error("Unexpected URL in mock");
  });
  const { fundsNotice } = await import("../src/features/commands.js");
  assert.match(
    (await fundsNotice()).body,
    /Available Funds:\*\* 750R\$\n\*\*Pending Funds:\*\* 1,200R\$/,
  );
  pendingAvailable = false;
  assert.match((await fundsNotice()).body, /Pending Funds:\*\* Unavailable/);
});
