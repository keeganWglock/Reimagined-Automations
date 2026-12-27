import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, TextChannel } from "discord.js";
import { config } from "../src/core/config.ts";
import { serviceConfig } from "../src/core/serviceConfig.ts";
import {
  orderShirtReserved,
  serialOrder,
  type OrderStore,
  type OrderPayment,
  type ServiceOrder,
} from "../src/commerce/orderStore.ts";
import {
  freeRotationShirts,
  packageShirtReserved,
  withShirtReservation,
} from "../src/commerce/paymentPool.ts";
import { availablePaymentShirts } from "../src/commerce/packages.ts";
import { chargedPrice, shirtId } from "../src/commerce/roblox.ts";
import { handleOrderMessage, orderCommands, queueOrderRename } from "../src/commerce/orders.ts";
import {
  servicesPayload,
  statusPayload,
  openingPayload,
  readyPayload,
  paymentPayload,
  orderLogPayload,
  orderTranscriptPayload,
} from "../src/embeds/services.ts";

const sample: ServiceOrder = {
  id: "0123456",
  service: "Liveries",
  owner: "100000000000000001",
  ownerName: "customer",
  designer: "100000000000000002",
  designerName: "designer",
  products: "Police liveries",
  description: "Example design",
  quantity: 2,
  budget: 700,
  status: "onboarding",
  createdAt: Date.now(),
  confirmed: false,
  referenceReceived: false,
  threadId: "100000000000000003",
  payments: [],
};
const payment: OrderPayment = {
  id: "test",
  assetId: "73906263929905",
  url: "https://www.roblox.com/catalog/73906263929905/Rotation-1",
  robloxId: "42",
  price: 700,
  charged: chargedPrice(700),
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  state: "active",
};

test("orders share exactly the same ten rotation shirts as packages", () => {
  assert.deepEqual(serviceConfig.paymentShirtUrls, config.packages.paymentShirtUrls);
  assert.equal(new Set(serviceConfig.paymentShirtUrls.map(shirtId)).size, 10);
  assert.equal(serviceConfig.logChannel, "1585454620954599518");
  assert.equal(serviceConfig.transcriptChannel, "1585455695845925007");
});

test("active and retired reservations block both checkout pools; released shirts return", () => {
  const [first, second] = config.packages.paymentShirtUrls.map(shirtId);
  assert.ok(first && second);
  const packageOrders = {
    existing: { assetId: first, status: "awaiting-payment" as const },
  };
  const candidates = availablePaymentShirts(packageOrders);
  assert.equal(packageShirtReserved(packageOrders.existing), true);
  assert.equal(packageShirtReserved({ status: "retired", shirtClosed: true }), true);
  assert.equal(packageShirtReserved({ status: "delivered", shirtClosed: true }), false);
  assert.equal(orderShirtReserved(payment), true);
  assert.equal(
    orderShirtReserved({
      ...payment,
      state: "retired",
      closedAt: payment.createdAt,
    }),
    true,
  );
  assert.equal(
    orderShirtReserved({
      ...payment,
      state: "paid",
      closedAt: payment.createdAt,
      panelDisabled: false,
    }),
    true,
  );
  assert.equal(
    orderShirtReserved({
      ...payment,
      state: "paid",
      closedAt: payment.createdAt,
      panelDisabled: true,
    }),
    false,
  );
  assert.equal(orderShirtReserved({ ...payment, state: "released" }), false);
  const free = freeRotationShirts(candidates, new Set([second]));
  assert.equal(free.length, 8);
  assert.ok(free.every((url) => shirtId(url) !== first && shirtId(url) !== second));
});

test("shared reservation lock prevents simultaneous selection and survives failed work", async () => {
  const used = new Set<string>();
  const select = () =>
    withShirtReservation(async () => {
      const url = freeRotationShirts(serviceConfig.paymentShirtUrls, used)[0];
      assert.ok(url);
      const asset = shirtId(url);
      assert.ok(asset);
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(used.has(asset), false);
      used.add(asset);
      return asset;
    });
  const ids = await Promise.all([select(), select()]);
  assert.notEqual(ids[0], ids[1]);
  await assert.rejects(
    withShirtReservation(async () => {
      throw new Error("test failure");
    }),
  );
  await select();
  assert.equal(used.size, 3);
});

test("service command and panels serialize with separate statuses and exact department mention", () => {
  assert.equal(orderCommands[0]?.name, "servicestatus");
  const main = JSON.stringify(servicesPayload().components);
  assert.match(main, /Select an order type/);
  assert.doesNotMatch(main, /Current Statuses/);
  const emoji =
    "<:closed1:111111111111111111><:closed2:222222222222222222><:closed3:333333333333333333>";
  const status = JSON.stringify(
    statusPayload(
      {
        Liveries: "closed",
        Clothing: "opened",
        Graphics: "delayed",
        Development: "reimagined",
      },
      { closed: emoji },
    ).components,
  );
  assert.ok(status.includes(emoji));
  assert.match(status, /Current Statuses/);
  assert.equal(openingPayload(sample).components.length, 2);
  const ready = readyPayload(sample, serviceConfig.designerRoles.Liveries);
  assert.deepEqual(ready.allowedMentions.roles, ["1585424993578389625"]);
  assert.doesNotMatch(JSON.stringify(ready.components), new RegExp(serviceConfig.designerRole));
});

test("payment and transcript payloads use correct 90% payout and one customer link", () => {
  assert.match(JSON.stringify(paymentPayload(sample, payment).components), /1,000 R\$/);
  const log = JSON.stringify(orderLogPayload(sample, payment, "designer", "customer").components);
  assert.match(log, /Designer Earnings \(90%\):\*\* 630 R\$/);
  const closed = {
    ...sample,
    closure: {
      closer: sample.designer!,
      reason: "Completed",
      closedAt: Date.now(),
      transcript: "https://www.cookie-api.com/transcripts/example",
      referencesTranscript: "https://www.cookie-api.com/transcripts/references",
    },
  };
  const dm = JSON.stringify(orderTranscriptPayload(closed).components);
  assert.match(dm, /Onboarding Information/);
  assert.match(dm, /0123456/);
  assert.doesNotMatch(dm, /References Transcript/);
  assert.match(
    JSON.stringify(orderTranscriptPayload(closed, true).components),
    /References Transcript/,
  );
});

function commandFixture() {
  const channelId = "100000000000000010";
  const order: ServiceOrder = {
    ...sample,
    channelId,
    status: "claimed",
    payments: [],
  };
  const store: OrderStore = {
    statuses: {
      Liveries: "opened",
      Clothing: "closed",
      Graphics: "closed",
      Development: "closed",
    },
    orders: { [order.id]: order },
  };
  const sent: string[] = [];
  const edited: string[] = [];
  const channel = {
    isSendable: () => true,
    send: async (payload: unknown) => {
      sent.push(JSON.stringify(payload));
      return {
        edit: async (next: unknown) => {
          edited.push(JSON.stringify(next));
        },
        delete: async () => undefined,
      };
    },
  };
  const message = {
    author: { bot: false, id: order.designer },
    guildId: config.guildId,
    channelId,
    content: "-pr 500",
    channel,
    attachments: { some: () => false },
    client: { channels: { fetch: async () => null } },
    delete: async () => undefined,
  } as unknown as Message;
  return { order, store, sent, edited, message };
}

test("order commands explain missing tickets, reference threads and unauthorized designers", async () => {
  const { store, sent, message, order } = commandFixture();
  const outside = { ...message, channelId: "100000000000000011" } as Message;
  assert.equal(await handleOrderMessage(outside, async () => store), true);
  assert.match(sent.pop() ?? "", /active Services order ticket/);
  const thread = { ...message, channelId: order.threadId } as Message;
  assert.equal(await handleOrderMessage(thread, async () => store), true);
  assert.match(sent.pop() ?? "", /main order channel/);
  const wrongUser = {
    ...message,
    author: { bot: false, id: order.owner },
  } as Message;
  assert.equal(await handleOrderMessage(wrongUser, async () => store), true);
  assert.match(sent.pop() ?? "", /Only the assigned designer/);
});

test("payment command acknowledges before the order queue clears and rejects repeated requests", async () => {
  const { store, sent, edited, message } = commandFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocked = serialOrder(() => gate);
  const request = handleOrderMessage(message, async () => store);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(sent[0] ?? "", /Preparing your payment request/);
    assert.equal(await handleOrderMessage(message, async () => store), true);
    assert.match(sent[1] ?? "", /already being processed/);
  } finally {
    release();
    await blocked;
    await request;
  }
  assert.match(edited[0] ?? "", /Order channel unavailable/);
});

test("slow channel renames do not block order work and coalesce newer status names", async () => {
  const { order } = commandFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const names: string[] = [];
  const channel = {
    id: order.channelId,
    name: "old-name",
    setName: async (name: string) => {
      names.push(name);
      if (names.length === 1) await gate;
    },
  } as unknown as TextChannel;
  queueOrderRename(channel, { ...order, status: "started" });
  queueOrderRename(channel, { ...order, status: "hold" });
  queueOrderRename(channel, { ...order, status: "payment" });
  try {
    assert.equal(await serialOrder(async () => 42), 42);
    assert.deepEqual(names, ["🟢-designer"]);
  } finally {
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(names, ["🟢-designer", "🔴-designer"]);
});
