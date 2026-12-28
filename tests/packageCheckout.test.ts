import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/core/config.ts";
import {
  chargedPrice,
  dockLinkedRobloxId,
  findSale,
  isPaymentGroupShirt,
  minimumPackagePrice,
  shirtId,
  updateShirtPrice,
} from "../src/commerce/roblox.ts";
import {
  availablePaymentShirts,
  inspectPaymentShirts,
  packageCheckoutConflict,
} from "../src/commerce/packages.ts";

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
    availablePaymentShirts({
      active: { assetId: first, status: "awaiting-payment" },
    }).length,
    9,
  );
  assert.equal(
    availablePaymentShirts({
      cancelled: { assetId: first, status: "cancelled" },
    }).length,
    10,
  );
  assert.equal(
    availablePaymentShirts({
      retired: { assetId: first, status: "retired", shirtClosed: true },
    }).length,
    9,
  );
});

test("shirt pool diagnostics identify the reason for each reservation", () => {
  const [first, second, third] = [
    "111904184269048",
    "80251391657256",
    "111013421899423",
  ];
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
      Creator: {
        Id: 11362748660,
        CreatorTargetId: 766046325,
        CreatorType: "Group",
      },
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
  await assert.rejects(
    updateShirtPrice("111904184269048", 29),
    /below 30 Robux/,
  );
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
          data: {
            linked: true,
            discordId: "buyer",
            robloxId: "123",
            lastVerifiedAt: null,
          },
        }),
        { status: 200 },
      );
    assert.equal(await dockLinkedRobloxId("buyer"), "123");
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          status: 404,
          error: { code: "LINK_NOT_FOUND", message: "No link" },
        }),
        { status: 404 },
      );
    assert.equal(await dockLinkedRobloxId("buyer"), undefined);
  } finally {
    globalThis.fetch = priorFetch;
    if (priorKey === undefined) delete process.env.DOCK_API_KEY;
    else process.env.DOCK_API_KEY = priorKey;
  }
});

test("published rotation shirt uses collectible pricing and off-sale endpoints", async () => {
  const originalFetch = globalThis.fetch;
  const previousCookie = process.env.ROBLOX_COOKIE;
  process.env.ROBLOX_COOKIE = "test-cookie-not-a-real-credential";
  const assetId = "73906263929905";
  const collectible = "11111111-2222-3333-4444-555555555555";
  let forSale = false;
  let price = 0;
  const changes: Record<string, unknown>[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === `https://economy.roblox.com/v2/assets/${assetId}/details`) {
        return Response.json({
          Creator: { CreatorTargetId: 766046325, CreatorType: "Group" },
          AssetTypeId: 2,
          IsForSale: forSale,
          PriceInRobux: price,
          CollectibleItemId: collectible,
        });
      }
      assert.equal(
        url,
        `https://itemconfiguration.roblox.com/v1/collectibles/${collectible}`,
      );
      assert.equal(init?.method, "PATCH");
      const body = JSON.parse(String(init.body));
      for (const field of [
        "saleStatus",
        "priceInRobux",
        "priceOffset",
        "isFree",
        "optOutFromRegionalPricing",
        "quantityLimitPerUser",
        "resaleRestriction",
        "saleLocationConfiguration",
      ]) {
        if (body[field] == null)
          return Response.json({ errors: [{ code: 8 }] }, { status: 400 });
      }
      assert.deepEqual(body.saleLocationConfiguration, {
        places: [],
        saleLocationType: 1,
      });
      assert.equal(body.quantityLimitPerUser, 0);
      assert.equal(body.resaleRestriction, 2);
      changes.push(body);
      forSale = body.saleStatus === 0;
      if (forSale) price = body.priceInRobux;
      return Response.json({});
    };
    await updateShirtPrice(assetId, 358);
    assert.equal(price, 358);
    assert.equal(forSale, true);
    assert.equal(changes[0]?.optOutFromRegionalPricing, true);
    const { closeShirt } = await import("../src/commerce/roblox.ts");
    await closeShirt(assetId);
    assert.equal(forSale, false);
    assert.deepEqual(changes[1], { ...changes[0], saleStatus: 1 });
  } finally {
    globalThis.fetch = originalFetch;
    if (previousCookie === undefined) delete process.env.ROBLOX_COOKIE;
    else process.env.ROBLOX_COOKIE = previousCookie;
  }
});

test("Roblox HTTP 429 shows a friendly retry message and suppresses repeated sales requests", async () => {
  const originalFetch = globalThis.fetch;
  const previousCookie = process.env.ROBLOX_COOKIE;
  process.env.ROBLOX_COOKIE = "test-cookie-not-a-real-credential";
  const options = {
    assetId: "104790777799466",
    robloxId: "123",
    amount: 358,
    start: "2026-12-26T00:00:00Z",
    end: "2026-12-27T00:00:00Z",
    used: new Set<string>(),
  };
  let calls = 0;
  try {
    globalThis.fetch = async (input) => {
      assert.match(String(input), /\/transactions\?/);
      calls += 1;
      return Response.json(
        { errors: [{ code: 0 }] },
        { status: 429, headers: { "Retry-After": "300" } },
      );
    };
    const expected =
      "RateLimited, too many requests, try again in 5 minutes. Thank you for your patience and cooperation.";
    await assert.rejects(findSale(options), {
      message: expected,
      status: 429,
      apiCode: 0,
    });
    await assert.rejects(findSale(options), {
      message: expected,
      status: 429,
      apiCode: 0,
    });
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousCookie === undefined) delete process.env.ROBLOX_COOKIE;
    else process.env.ROBLOX_COOKIE = previousCookie;
  }
});

test("an unresolved package checkout blocks only its own listing, while rotation reservations stay protected", () => {
  for (const status of [
    "preparing",
    "awaiting-payment",
    "paid",
    "sending",
    "pending-review",
    "retired",
    "delivery-pending",
  ] as const) {
    const saved = {
      id: "old",
      buyerId: "buyer",
      packageId: "old-package",
      status,
      assetId: "111904184269048",
      shirtClosed: false,
    };
    assert.equal(
      packageCheckoutConflict(saved, "buyer", "new-package", false),
      false,
    );
    assert.equal(
      packageCheckoutConflict(saved, "buyer", "old-package", false),
      true,
    );
    assert.equal(
      packageCheckoutConflict(saved, "other-buyer", "old-package", false),
      false,
    );
    assert.equal(
      packageCheckoutConflict(saved, "other-buyer", "old-package", true),
      true,
    );
    assert.equal(availablePaymentShirts({ old: saved }).length, 9);
  }
  for (const status of ["delivered", "cancelled"] as const) {
    const saved = { buyerId: "buyer", packageId: "old-package", status };
    assert.equal(
      packageCheckoutConflict(saved, "buyer", "old-package", false),
      false,
    );
  }
});
