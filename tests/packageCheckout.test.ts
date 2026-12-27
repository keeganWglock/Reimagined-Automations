import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/core/config.ts";
import {
  chargedPrice,
  dockLinkedRobloxId,
  isPaymentGroupShirt,
  minimumPackagePrice,
  shirtId,
  updateShirtPrice,
} from "../src/commerce/roblox.ts";
import { availablePaymentShirts, inspectPaymentShirts } from "../src/commerce/packages.ts";

test("only the ten supplied shirts are available for checkout", () => {
  assert.equal(config.packages.paymentGroupId, "766046325");
  const ids = config.packages.paymentShirtUrls.map((url) => shirtId(url));
  assert.deepEqual(ids, [
    "111904184269048",
    "80251391657256",
    "111013421899423",
    "104790777799466",
    "102809475915962",
    "102922720220073",
    "138559674873274",
    "71225730701239",
    "126267302952947",
    "73906263929905",
  ]);
  assert.equal(new Set(ids).size, 10);
});

test("checkout offers free shirts and releases cancelled reservations", () => {
  const first = "111904184269048";
  assert.equal(availablePaymentShirts({}).length, 10);
  assert.equal(
    availablePaymentShirts({ active: { assetId: first, status: "awaiting-payment" } }).length,
    9,
  );
  assert.equal(
    availablePaymentShirts({ cancelled: { assetId: first, status: "cancelled" } }).length,
    10,
  );
  assert.equal(
    availablePaymentShirts({ retired: { assetId: first, status: "retired", shirtClosed: true } })
      .length,
    9,
  );
});

test("shirt pool diagnostics identify the reason for each reservation", () => {
  const [first, second, third] = ["111904184269048", "80251391657256", "111013421899423"];
  const pool = inspectPaymentShirts({
    active: { assetId: first, status: "awaiting-payment" },
    retired: { assetId: second, status: "retired", shirtClosed: true },
    unclosed: { assetId: third, status: "delivered", shirtClosed: false },
  });

  assert.equal(pool.active, 1);
  assert.equal(pool.retired, 1);
  assert.equal(pool.unclosed, 1);
  assert.equal(pool.availableUrls.length, 7);
});

test("shirt ownership uses CreatorTargetId rather than the creator record ID", () => {
  assert.equal(
    isPaymentGroupShirt({
      Creator: { Id: 11362748660, CreatorTargetId: 766046325, CreatorType: "Group" },
      AssetTypeId: 2,
    }),
    true,
  );
  assert.equal(
    isPaymentGroupShirt({
      Creator: { Id: 766046325, CreatorTargetId: 123, CreatorType: "Group" },
      AssetTypeId: 2,
    }),
    false,
  );
});

test("package pricing and shirt updates enforce the 30 Robux minimum", async () => {
  assert.equal(minimumPackagePrice, 30);
  assert.equal(chargedPrice(30), 43); // Includes the existing 30 percent Roblox fee.
  assert.throws(() => chargedPrice(29), /at least 30 Robux/);
  await assert.rejects(updateShirtPrice("111904184269048", 29), /below 30 Robux/);
});

test("Dock account lookup handles both a linked account and no link", async () => {
  const priorFetch = globalThis.fetch;
  const priorKey = process.env.DOCK_API_KEY;
  process.env.DOCK_API_KEY = "test-key";
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          status: 200,
          data: { linked: true, discordId: "buyer", robloxId: "123", lastVerifiedAt: null },
        }),
        { status: 200 },
      );
    assert.equal(await dockLinkedRobloxId("buyer"), "123");
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ status: 404, error: { code: "LINK_NOT_FOUND", message: "No link" } }),
        { status: 404 },
      );
    assert.equal(await dockLinkedRobloxId("buyer"), undefined);
  } finally {
    globalThis.fetch = priorFetch;
    if (priorKey === undefined) delete process.env.DOCK_API_KEY;
    else process.env.DOCK_API_KEY = priorKey;
  }
});
