import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSalesGate,
  salesRetryDelay,
} from "../src/integrations/robloxSales.ts";

const url =
  "https://economy.roblox.com/v2/groups/766046325/transactions?transactionType=Sale&limit=100&sortOrder=Desc";
const cookie = "mock-cookie-not-a-real-secret";

function clock() {
  let time = 1000000;
  const waits: number[] = [];
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
    sleep: async (ms: number) => {
      waits.push(ms);
      time += ms;
    },
    waits,
  };
}

test("concurrent checkout and health reads reuse a sales response, then refresh after its TTL", async () => {
  const c = clock();
  let calls = 0;
  const gate = createSalesGate({
    ...c,
    fetcher: async () => {
      calls += 1;
      return Response.json({ data: calls === 1 ? [] : [{ id: "paid-sale" }] });
    },
  });
  const results = await Promise.all(
    Array.from({ length: 10 }, () => gate(url, cookie)),
  );
  assert.equal(calls, 1);
  for (const result of results)
    assert.deepEqual(await result.json(), { data: [] });
  c.advance(20001);
  assert.deepEqual(await (await gate(url, cookie)).json(), {
    data: [{ id: "paid-sale" }],
  });
  assert.equal(calls, 2);
});

test("group sales 429 applies across customers, pages and credentials until Retry-After elapses", async () => {
  const c = clock();
  let calls = 0;
  const gate = createSalesGate({
    ...c,
    fetcher: async () => {
      calls += 1;
      return calls === 1
        ? Response.json(
            { errors: [{ code: 0 }] },
            { status: 429, headers: { "Retry-After": "120" } },
          )
        : Response.json({ data: [{ id: "sale" }] });
    },
  });
  assert.equal((await gate(url, cookie)).status, 429);
  c.advance(119999);
  const blocked = await Promise.all([
    gate(url, cookie),
    gate(`${url}&cursor=page2`, cookie),
    gate(url, "other-cookie"),
  ]);
  for (const response of blocked) {
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), { errors: [{ code: 0 }] });
  }
  assert.equal(calls, 1);
  c.advance(1);
  assert.deepEqual(await (await gate(url, cookie)).json(), {
    data: [{ id: "sale" }],
  });
  assert.equal(calls, 2);
});

test("distinct sales pages are paced and cached separately, and cached access is not shared across cookies", async () => {
  const c = clock();
  const calls: number[] = [];
  const gate = createSalesGate({
    ...c,
    fetcher: async () => {
      calls.push(c.now());
      return Response.json({ data: [] });
    },
  });
  await Promise.all([
    gate(url, cookie),
    gate(`${url}&cursor=page2`, cookie),
    gate(url, "other-cookie"),
  ]);
  assert.deepEqual(calls, [1000000, 1005000, 1010000]);
  await gate(url, cookie);
  await gate(`${url}&cursor=page2`, cookie);
  assert.equal(calls.length, 3);
});

test("malformed sales responses and non-429 errors are not cached or treated as no sale", async () => {
  const c = clock();
  let calls = 0;
  const gate = createSalesGate({
    ...c,
    fetcher: async () => {
      calls += 1;
      if (calls === 1)
        return Response.json({ errors: [{ code: 8 }] }, { status: 400 });
      if (calls === 2) return Response.json({ unexpected: true });
      return Response.json({ data: [{ id: "sale" }] });
    },
  });
  const error = await gate(url, cookie);
  assert.equal(error.status, 400);
  assert.deepEqual(await error.json(), { errors: [{ code: 8 }] });
  assert.deepEqual(await (await gate(url, cookie)).json(), {
    unexpected: true,
  });
  assert.deepEqual(await (await gate(url, cookie)).json(), {
    data: [{ id: "sale" }],
  });
  assert.equal(calls, 3);
});

test("Retry-After supports seconds, HTTP dates and exponential fallback cooldown", async () => {
  assert.equal(salesRetryDelay("120", 0), 120000);
  assert.equal(salesRetryDelay(new Date(180000).toUTCString(), 60000), 120000);
  assert.equal(salesRetryDelay(null, 0), 60000);
  const c = clock();
  let calls = 0;
  const gate = createSalesGate({
    ...c,
    fetcher: async () => {
      calls += 1;
      return Response.json({}, { status: 429 });
    },
  });
  await gate(url, cookie);
  c.advance(60000);
  await gate(url, cookie);
  c.advance(119999);
  await gate(url, cookie);
  assert.equal(calls, 2);
  c.advance(1);
  await gate(url, cookie);
  assert.equal(calls, 3);
});

test("shared checkout snapshot still matches buyer, asset, amount, time and unused transaction", async () => {
  const originalFetch = globalThis.fetch;
  const previousCookie = process.env.ROBLOX_COOKIE;
  process.env.ROBLOX_COOKIE = cookie;
  let calls = 0;
  const base = {
    created: "2026-12-27T09:12:00Z",
    agent: { id: 123, type: "User" },
    details: { id: 104790777799466 },
    currency: { amount: 250, type: "Robux" },
  };
  try {
    globalThis.fetch = async (input) => {
      assert.equal(String(input), url);
      calls += 1;
      return Response.json({
        data: [
          { ...base, idHash: "wrong-buyer", agent: { id: 456, type: "User" } },
          { ...base, idHash: "wrong-shirt", details: { id: 73906263929905 } },
          {
            ...base,
            idHash: "wrong-amount",
            currency: { amount: 30, type: "Robux" },
          },
          { ...base, idHash: "old-sale", created: "2026-12-27T08:00:00Z" },
          { ...base, idHash: "right-sale" },
        ],
      });
    };
    const { findSale } = await import("../src/commerce/roblox.ts");
    const options = {
      assetId: "104790777799466",
      robloxId: "123",
      amount: 358,
      start: "2026-12-27T09:11:00Z",
      end: "2026-12-27T09:13:00Z",
      used: new Set<string>(),
    };
    assert.equal(await findSale(options), "right-sale");
    options.used.add("right-sale");
    assert.equal(await findSale(options), undefined);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousCookie === undefined) delete process.env.ROBLOX_COOKIE;
    else process.env.ROBLOX_COOKIE = previousCookie;
  }
});
