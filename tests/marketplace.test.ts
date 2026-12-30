import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "../src/core/config.ts";
import { shirtId } from "../src/commerce/roblox.ts";
import {
  products,
  consumeEntitlement,
  scheduledQueue,
  reserveMarketSlot,
  finishScheduledSlot,
  estimateSlot,
  giveawayEnd,
  type MarketState,
  type Submission,
  type Entitlement,
} from "../src/commerce/marketplaceStore.ts";
import { marketplaceCharge } from "../src/commerce/marketplacePayments.ts";
import {
  advertisementPayload,
  giveawayPayload,
  marketplaceCommands,
  marketplaceEmbedPreview,
  marketplacePanel,
  submissionModal,
} from "../src/features/marketplace.ts";
import {
  reviewDuplicate,
  reviewModal,
  reviewPayload,
  reviewStats,
  type Review,
} from "../src/features/reviews.ts";
const job = (
  id: string,
  createdAt: number,
  postage: Submission["postage"] = "standard",
  product: Submission["product"] = "everyone",
): Submission => ({
  id,
  createdAt,
  postage,
  product,
  owner: "123456789012345678",
  name: "Example",
  invite: "https://discord.gg/example",
  description: "@everyone @here",
  prize: "100 R$",
  duration: "1m",
  entries: [],
  state: "queued",
});
const state = (): MarketState => ({
  version: 1,
  submissions: [],
  entitlements: [],
});
const entitlement = (
  id: string,
  product: Entitlement["product"],
  owner = "123456789012345678",
): Entitlement => ({
  id,
  product,
  owner,
  reference: id,
  issuedBy: "Roblox",
  issuedAt: 0,
});
const serialize = (p: { components: { toJSON(): unknown }[] }) =>
  p.components.map((c) => c.toJSON());
test("marketplace prices are final charges and never grossed up again", () => {
  assert.deepEqual(
    Object.values(products).map((p) => p.price),
    [75, 115, 150, 300, 350, 250, 450, 850],
  );
  for (const key of Object.keys(products) as (keyof typeof products)[])
    assert.equal(marketplaceCharge(key), products[key].price);
  assert.equal(config.marketplace.paymentsEnabled, true);
});
test("priority FIFO precedes standard; due slots survive restart and remain 6 PM Eastern across daylight saving", () => {
  const s = state(),
    now = Date.parse("2026-03-06T15:00:00Z");
  s.submissions.push(
    job("a", now),
    job("b", now + 1, "priority"),
    job("c", now + 2, "priority"),
    job("d", now + 3),
    job("instant", now + 4, "instant"),
    job("channel", now + 5, "instant", "channel"),
  );
  reserveMarketSlot(s, now);
  assert.equal(
    new Date(s.nextScheduledAt!).toISOString(),
    "2026-03-06T23:00:00.000Z",
  );
  const q = scheduledQueue(
    JSON.parse(JSON.stringify(s)) as MarketState,
    now + 10 * 86400000,
  );
  assert.deepEqual(
    q.map((x) => x.job.id),
    ["b", "c", "a", "d"],
  );
  assert.equal(new Date(q[1]!.at).toISOString(), "2026-03-08T22:00:00.000Z");
  assert.equal(estimateSlot(s, "priority", now + 100).position, 3);
  assert.equal(estimateSlot(s, "standard", now + 100).position, 5);
  assert.equal(estimateSlot(s, "instant", now).position, 0);
  q[0]!.job.state = "posted";
  s.submissions[1]!.state = "posted";
  finishScheduledSlot(s, Date.parse("2026-03-06T23:00:05Z"));
  assert.equal(
    new Date(s.nextScheduledAt!).toISOString(),
    "2026-03-08T22:00:00.000Z",
  );
});
test("one entitlement is bound to one owner and one product, and postage is consumed once", () => {
  const s = state();
  s.entitlements.push(
    entitlement("ad", "everyone"),
    entitlement("postage", "priority"),
    entitlement("channel", "channel"),
  );
  const j = job("j", 0, "priority");
  assert.throws(
    () => consumeEntitlement(s, "ad", "other", j, "postage"),
    /not available/,
  );
  assert.throws(() => consumeEntitlement(s, "ad", j.owner, j), /Postage/);
  consumeEntitlement(s, "ad", j.owner, j, "postage");
  assert.equal(s.entitlements[0]!.usedBy, j.id);
  assert.equal(s.entitlements[1]!.usedBy, j.id);
  assert.throws(() =>
    consumeEntitlement(s, "ad", j.owner, job("j2", 1), "postage"),
  );
  const c = job("c", 1, "instant", "channel");
  consumeEntitlement(s, "channel", c.owner, c);
  assert.equal(s.entitlements[2]!.usedBy, c.id);
});
test("calendar month giveaways and invalid durations", () => {
  assert.equal(
    new Date(
      giveawayEnd(Date.parse("2026-02-27T23:00:00Z"), "1m"),
    ).toISOString(),
    "2026-03-27T22:00:00.000Z",
  );
  assert.equal(
    new Date(
      giveawayEnd(Date.parse("2027-01-31T23:00:00Z"), "1m"),
    ).toISOString(),
    "2027-02-28T23:00:00.000Z",
  );
  assert.throws(() => giveawayEnd(0, "0d"));
  assert.throws(() => giveawayEnd(0, "13m"));
});
test("all marketplace panels, modals and previews serialize and previews cannot ping", () => {
  assert.ok(serialize(marketplacePanel()).length);
  for (const kind of [
    "panel",
    "ads",
    "giveaways",
    "channels",
    "membership",
    "postage",
    "advertisement",
    "giveaway",
    "paid-channel",
    "queue",
    "calculator",
    "payment",
    "claim",
    "order-review",
    "package-review",
    "review-dashboard",
  ]) {
    const p = marketplaceEmbedPreview(kind);
    assert.ok(serialize(p).length, kind);
    assert.deepEqual(p.allowedMentions.parse, []);
    const check = (x: unknown) => {
      if (!x || typeof x !== "object") return;
      const v = x as Record<string, unknown>;
      if (v.type === 2) assert.equal(v.disabled, true, kind);
      for (const val of Object.values(v))
        if (Array.isArray(val)) val.forEach(check);
        else check(val);
    };
    serialize(p).forEach(check);
  }
  for (const p of ["none", "here", "everyone", "channel", "giveaway"] as const)
    assert.ok(
      submissionModal(p, "test", false, true).toJSON().components.length <= 5,
    );
  assert.ok(
    submissionModal("none", "manual-123", true).toJSON().components.length <= 5,
  );
  assert.deepEqual(
    marketplaceCommands.map((c) => c.name),
    ["ad", "advertisement", "giveaway", "marketplace"],
  );
  const ad = advertisementPayload({
    ...job("test", 0, "standard", "none"),
    ping: "none",
  });
  assert.deepEqual(ad.allowedMentions.parse, []);
  assert.ok(!JSON.stringify(serialize(ad)).includes('"content":"@everyone'));
  assert.deepEqual(
    giveawayPayload({ ...job("test", 0, "standard", "giveaway"), ended: true })
      .allowedMentions.parse,
    [],
  );
});
test("review models use exact star count, statistics and duplicate protection", () => {
  const r: Review = {
    id: "r",
    kind: "order",
    source: "sale",
    author: "123456789012345678",
    subject: "123456789012345679",
    service: "Liveries",
    rating: 4,
    feedback: "Good",
    createdAt: 100,
  };
  assert.equal(
    (
      JSON.stringify(serialize(reviewPayload(r))).match(
        /1585904962007867484/g,
      ) ?? []
    ).length,
    4,
  );
  assert.deepEqual(
    reviewStats(
      [r, { ...r, id: "b", rating: 2, createdAt: 101 }],
      "order",
      r.subject,
    ),
    { count: 2, average: 3, recent: 2 },
  );
  assert.equal(reviewDuplicate([r], r), true);
  assert.equal(reviewDuplicate([r], { ...r, source: "other" }), false);
  for (const kind of ["employee", "order", "package"] as const)
    assert.ok(
      reviewModal(kind, "x", {
        subject: r.subject,
        service: r.service,
      }).toJSON().components.length <= 5,
    );
});
const href = (file: string) => new URL(file, import.meta.url).href;
function run(dir: string, body: string) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `import assert from 'node:assert/strict';import {loadMarket,saveMarket,reservedMarketShirts,usedMarketTransactions} from ${JSON.stringify(href("../src/commerce/marketplaceStore.ts"))};import {prepareMarketPayment,reconcileMarketPayment} from ${JSON.stringify(href("../src/commerce/marketplacePayments.ts"))};import {config} from ${JSON.stringify(href("../src/core/config.ts"))};import {shirtId} from ${JSON.stringify(href("../src/commerce/roblox.ts"))};import {marketTick} from ${JSON.stringify(href("../src/features/marketplace.ts"))};import {ChannelType} from 'discord.js';${body}`,
    ],
    {
      env: {
        ...process.env,
        REIMAGINED_DATA_DIR: dir,
        ROBLOX_COOKIE: "mock-cookie-not-a-real-credential",
        DOCK_API_KEY: "mock-key",
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
}
test("mocked checkout reserves a different shirt, charges exact gross, verifies matching sale, and never edits old ledgers", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rd-market-"));
  try {
    const packages = JSON.stringify({
      packages: {},
      orders: {
        p: {
          assetId: shirtId(config.packages.paymentShirtUrls[0]!),
          status: "awaiting-payment",
        },
      },
      credits: {},
      creditHistory: [],
    });
    const orders = JSON.stringify({
      statuses: {},
      orders: {
        o: {
          payments: [
            {
              assetId: shirtId(config.packages.paymentShirtUrls[1]!),
              state: "active",
              transactionId: "used",
            },
          ],
        },
      },
    });
    await writeFile(path.join(dir, "packages.json"), packages);
    await writeFile(path.join(dir, "serviceOrders.json"), orders);
    run(
      dir,
      `
const forbidden=config.packages.paymentShirtUrls.slice(0,2).map(shirtId);const collective='11111111-2222-3333-4444-555555555555';let forSale=false,price=0,asset,changes=0,queries=0,saleTime;
globalThis.fetch=async(input,init)=>{const url=String(input);if(url.includes('transactions?')){queries++;return Response.json({data:[{idHash:'used',created:saleTime,agent:{id:123,type:'User'},details:{id:asset},currency:{amount:105,type:'Robux'}},{idHash:'wrong-buyer',created:saleTime,agent:{id:456,type:'User'},details:{id:asset},currency:{amount:105,type:'Robux'}},{idHash:'market-sale',created:saleTime,agent:{id:123,type:'User'},details:{id:asset},currency:{amount:105,type:'Robux'}}]});}if(url.includes('/v2/assets/')){asset=url.split('/')[5];return Response.json({Creator:{CreatorTargetId:766046325,CreatorType:'Group'},AssetTypeId:2,IsForSale:forSale,PriceInRobux:price,CollectibleItemId:collective});}if(url.includes('/collectibles/')){const b=JSON.parse(init.body);forSale=b.saleStatus===0;price=b.priceInRobux;changes++;return Response.json({});}return Response.json({status:200,data:{linked:true,discordId:'123456789012345678',robloxId:'123'}});};
const p=await prepareMarketPayment('123456789012345678','everyone');saleTime=new Date(p.createdAt).toISOString();assert.equal(price,150);assert.equal(changes,1);assert(!forbidden.includes(p.assetId));assert((await reservedMarketShirts()).has(p.assetId));assert.equal((await prepareMarketPayment(p.owner,'everyone')).id,p.id);assert.equal(changes,1);await assert.rejects(reconcileMarketPayment('other',p.id));const r=await reconcileMarketPayment(p.owner,p.id);assert.equal(r.paid,true);assert.equal(r.p.transactionId,'market-sale');assert.equal(forSale,false);assert.equal(changes,2);assert(!(await reservedMarketShirts()).has(p.assetId));assert.deepEqual(await usedMarketTransactions(),['market-sale']);assert.equal((await loadMarket()).entitlements.length,1);await reconcileMarketPayment(p.owner,p.id);assert.equal((await loadMarket()).entitlements.length,1);assert.equal(queries,1);`,
    );
    run(
      dir,
      `assert.deepEqual(await usedMarketTransactions(),['market-sale']);assert.equal((await loadMarket()).entitlements[0].product,'everyone');`,
    );
    assert.equal(
      await readFile(path.join(dir, "packages.json"), "utf8"),
      packages,
    );
    assert.equal(
      await readFile(path.join(dir, "serviceOrders.json"), "utf8"),
      orders,
    );
    await rm(path.join(dir, "marketplace.json"));
    run(dir, `await assert.rejects(loadMarket(),/ledger missing/);`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("due scheduler posts once, persists message ID and does not advance instant posts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rd-schedule-"));
  try {
    run(
      dir,
      `const now=Date.now();const j={id:'scheduled',owner:'123456789012345678',product:'everyone',postage:'standard',createdAt:now-86400000,name:'Example',invite:'https://discord.gg/example',description:'Test',entries:[],state:'queued'};await saveMarket({version:1,entitlements:[],submissions:[j,{...j,id:'instant',postage:'instant'}],nextScheduledAt:now-1000});let posts=0;const ch={id:config.channels.advertisements,type:ChannelType.GuildText,guildId:config.guildId,send:async p=>{posts++;assert(p.enforceNonce);return{id:String(posts)}}};const client={channels:{fetch:async()=>ch}};await marketTick(client);await marketTick(client);const s=await loadMarket();assert.equal(posts,2);assert(s.submissions.every(j=>j.state==='posted'&&j.messageId));assert(s.lastScheduledAt);assert.equal(s.nextScheduledAt,undefined);`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("paid channel creation, sponsored giveaway, expiry and winner selection are durable and target only the saved channel", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rd-market-channel-"));
  try {
    run(
      dir,
      `const now=Date.now();const owner='123456789012345678',member='123456789012345679';const parent={id:'parent',owner,product:'channel',postage:'instant',createdAt:now,name:'Example',invite:'https://discord.gg/example',description:'Test',channelName:'example',entries:[],state:'queued',giveawayId:'child'};const child={...parent,id:'child',product:'giveaway',parentId:'parent',giveawayId:undefined,prize:'Test prize',duration:'1d',entries:[],state:'queued'};await saveMarket({version:1,entitlements:[],submissions:[parent,child]});let create=0,posts=0,edits=0,deletes=0;const cat={type:ChannelType.GuildCategory,id:config.channels.paidChannelCategory};const ch={id:'created-channel',type:ChannelType.GuildText,guildId:config.guildId,parentId:cat.id,topic:'RD marketplace parent',permissionOverwrites:{edit:async id=>assert.equal(id,owner)},send:async p=>({id:'msg-'+(++posts)}),messages:{fetch:async()=>({edit:async()=>{edits++}})},delete:async()=>{deletes++}};const guild={channels:{fetch:async id=>id?cat:{find:()=>undefined},create:async opts=>{create++;assert.equal(opts.parent,cat.id);assert.equal(opts.topic,ch.topic);return ch}},members:{fetch:async ({user})=>({id:user})}};const client={guilds:{fetch:async()=>guild},channels:{fetch:async id=>{assert.equal(id,ch.id);return ch}}};await marketTick(client);await marketTick(client);let s=await loadMarket();assert.equal(create,1);assert.equal(posts,2);assert.equal(s.submissions[0].channelId,ch.id);assert(s.submissions[0].expiresAt>=now+30*86400000);assert.equal(s.submissions[1].channelId,ch.id);s.submissions[1].entries=[member];s.submissions[1].endsAt=now-1;s.submissions[0].expiresAt=now-1;await saveMarket(s);await marketTick(client);await marketTick(client);s=await loadMarket();assert.equal(s.submissions[1].winner,member);assert.equal(s.submissions[1].ended,true);assert.equal(s.submissions[1].endNotified,true);assert.equal(edits,1);assert.equal(posts,3);assert.equal(deletes,1);assert.equal(s.submissions[0].state,'expired');`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
