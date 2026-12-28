import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const stateModule = new URL("../src/core/state.ts", import.meta.url).href;
const packagesModule = new URL("../src/commerce/packages.ts", import.meta.url)
  .href;
const configModule = new URL("../src/core/config.ts", import.meta.url).href;
const ordersModule = new URL("../src/commerce/orderStore.ts", import.meta.url)
  .href;

function run(directory: string, body: string): string {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
       import { projectPath } from ${JSON.stringify(stateModule)};
       import { inspectPackageStorage, changeCredits, getCreditAccount, handlePackageInteraction } from ${JSON.stringify(packagesModule)};
       import { config } from ${JSON.stringify(configModule)};
       import { loadOrders } from ${JSON.stringify(ordersModule)};
       ${body}`,
    ],
    {
      env: { ...process.env, REIMAGINED_DATA_DIR: directory },
      encoding: "utf8",
      timeout: 20000,
    },
  );
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout;
}

async function fixture(directory: string) {
  const base = {
    id: "listed",
    field: "Liveries",
    product: "Uniforms",
    title: "Uniforms",
    customizable: false,
    description: "Test listing",
    price: 100,
    saleType: "multiple",
    requestedBy: "123456789012345678",
    status: "approved",
    createdAt: "2026-01-01T00:00:00Z",
    listingMessageId: "123456789012345679",
    showcaseFiles: [
      {
        name: "preview.png",
        path: "data/package-files/listed/preview.png",
        contentType: "image/png",
        size: 1,
      },
    ],
    deliveryFiles: [
      {
        name: "private.zip",
        path: "data/package-files/listed/private.zip",
        contentType: "application/zip",
        size: 1,
      },
    ],
  };
  const store = {
    packages: {
      listed: base,
      sold: { ...base, id: "sold", status: "sold", saleType: "singular" },
      pending: { ...base, id: "pending", status: "pending" },
    },
    orders: {
      existing: {
        id: "existing",
        packageId: "sold",
        status: "delivered",
        transactionId: "already-paid",
      },
    },
    credits: { customer: 10 },
    creditHistory: [],
  };
  await mkdir(path.join(directory, "package-files/listed"), {
    recursive: true,
  });
  await writeFile(
    path.join(directory, "package-files/listed/preview.png"),
    "p",
  );
  await writeFile(
    path.join(directory, "package-files/listed/private.zip"),
    "d",
  );
  await writeFile(path.join(directory, "packages.json"), JSON.stringify(store));
  await writeFile(
    path.join(directory, "serviceOrders.json"),
    JSON.stringify({
      statuses: { Liveries: "opened" },
      orders: { existing: { id: "existing" } },
    }),
  );
  return store;
}

test("external package ledger, files and reservations survive independent bot processes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "rd-package-storage-"));
  try {
    const original = await fixture(directory);
    run(
      directory,
      `
      assert.equal(projectPath("data", "packages.json"), ${JSON.stringify(path.join(directory, "packages.json"))});
      assert.equal(projectPath("data/package-files/listed/private.zip"), ${JSON.stringify(path.join(directory, "package-files/listed/private.zip"))});
      assert.equal((await inspectPackageStorage()).approved, 1);
      assert.equal((await inspectPackageStorage()).missingFiles, 0);
      assert.equal((await loadOrders()).orders.existing.id, "existing");
      const client = { channels: { fetch: async () => ({ type: 0, guildId: config.guildId, guild: { roles: { everyone: {} } }, permissionsFor: () => ({ has: () => false }), send: async () => ({}) }) } };
      await changeCredits(client, "customer", "staff", "add", 15);
    `,
    );
    // A second Node process has no prior in-memory data or module cache.
    run(
      directory,
      `
      const stats = await inspectPackageStorage();
      assert.equal(stats.approved, 1); assert.equal(stats.sold, 1); assert.equal(stats.pending, 1);
      assert.equal(stats.orders, 1); assert.equal(stats.missingFiles, 0);
      assert.equal((await getCreditAccount("customer")).balance, 25);
    `,
    );
    const saved = JSON.parse(
      await readFile(path.join(directory, "packages.json"), "utf8"),
    );
    assert.deepEqual(saved.packages, original.packages);
    assert.deepEqual(saved.orders, original.orders);
    assert.equal(saved.credits.customer, 25);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("missing private files or missing records do not start a checkout or reactivate sold packages", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "rd-package-storage-"));
  try {
    await fixture(directory);
    await rm(path.join(directory, "package-files/listed/private.zip"));
    run(
      directory,
      `
      assert.equal((await inspectPackageStorage()).missingFiles, 1);
      async function click(id) {
        let response;
        await handlePackageInteraction({
          id: "interaction", user: { id: "customer" }, guildId: config.guildId, customId: "pkg:buy:" + id,
          inGuild: () => true, isModalSubmit: () => false, isButton: () => true, isRepliable: () => true,
          reply: async (payload) => { response = payload.content; },
        });
        return response;
      }
      assert.match(await click("listed"), /files are temporarily unavailable/);
      assert.match(await click("sold"), /already been sold/);
      assert.match(await click("missing"), /saved listing could not be found/);
    `,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("missing migrated ledger fails closed instead of replacing it with empty balances", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "rd-package-storage-"));
  try {
    run(
      directory,
      `
      await assert.rejects(inspectPackageStorage(), /Persistent package ledger is missing/);
      await assert.rejects(getCreditAccount("customer"), /Persistent package ledger is missing/);
    `,
    );
    await assert.rejects(readFile(path.join(directory, "packages.json")), {
      code: "ENOENT",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("saved package checkout reopens the same payment after restart without another Roblox charge", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "rd-package-recover-"));
  try {
    const store = await fixture(directory);
    const saved = {
      id: "unresolved",
      packageId: "listed",
      buyerId: "customer",
      recipientId: "customer",
      gift: false,
      payment: "roblox",
      status: "awaiting-payment",
      amount: 143,
      checkoutKey: "saved-key",
      assetId: "111904184269048",
      robloxId: "123",
      shirtUrl: "https://www.roblox.com/catalog/111904184269048/Rotation-10",
      createdAt: new Date(Date.now() - 10000).toISOString(),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    Object.assign(store.orders, { unresolved: saved });
    await writeFile(
      path.join(directory, "packages.json"),
      JSON.stringify(store),
    );
    run(
      directory,
      `
      globalThis.fetch = async () => { throw new Error("Recovery must not contact Roblox or Dock just to reopen the listing"); };
      let response;
      await handlePackageInteraction({
        id: "interaction", user: { id: "customer" }, guildId: config.guildId, customId: "pkg:buy:listed",
        inGuild: () => true, isModalSubmit: () => false, isButton: () => true, isRepliable: () => true,
        reply: async (payload) => { response = payload; },
      });
      const payload = JSON.stringify(response);
      assert.match(payload, /Existing Package Checkout/);
      assert.match(payload, /pkg:method-roblox:saved-key/);
      assert.match(payload, /pkg:paid:saved-key/);
    `,
    );
    const unchanged = JSON.parse(
      await readFile(path.join(directory, "packages.json"), "utf8"),
    );
    assert.deepEqual(unchanged.orders.unresolved, saved);
    unchanged.orders.unresolved.status = "retired";
    unchanged.orders.unresolved.shirtClosed = true;
    unchanged.orders.unresolved.closedAt = new Date().toISOString();
    await writeFile(
      path.join(directory, "packages.json"),
      JSON.stringify(unchanged),
    );
    run(
      directory,
      `
      globalThis.fetch = async () => { throw new Error("Unexpected request"); };
      let response;
      await handlePackageInteraction({
        id: "interaction", user: { id: "customer" }, guildId: config.guildId, customId: "pkg:buy:listed",
        inGuild: () => true, isModalSubmit: () => false, isButton: () => true, isRepliable: () => true,
        reply: async (payload) => { response = payload; },
      });
      const payload = JSON.stringify(response);
      assert.match(payload, /pkg:paid:saved-key/);
      assert.doesNotMatch(payload, /Resume Payment/);
    `,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a new package checkout succeeds after an order payment even with an old unrelated package reservation", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "rd-package-new-after-order-"),
  );
  try {
    const store = await fixture(directory);
    Object.assign(store.packages, {
      old: { ...store.packages.listed, id: "old" },
    });
    const old = {
      id: "old-checkout",
      packageId: "old",
      buyerId: "customer",
      recipientId: "customer",
      gift: false,
      payment: "roblox",
      status: "awaiting-payment",
      amount: 143,
      assetId: "111904184269048",
      robloxId: "123",
      createdAt: new Date(Date.now() - 10000).toISOString(),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    Object.assign(store.orders, { [old.id]: old });
    await writeFile(
      path.join(directory, "packages.json"),
      JSON.stringify(store),
    );
    await writeFile(
      path.join(directory, "serviceOrders.json"),
      JSON.stringify({
        statuses: { Liveries: "opened" },
        orders: {
          completed: {
            id: "completed",
            owner: "customer",
            paidPaymentId: "confirmed",
            payments: [
              {
                id: "confirmed",
                state: "paid",
                assetId: "80251391657256",
                closedAt: new Date().toISOString(),
                panelDisabled: true,
                transactionId: "verified-service-sale",
              },
            ],
          },
          active: {
            id: "active",
            payments: [{ state: "active", assetId: "111013421899423" }],
          },
        },
      }),
    );
    run(
      directory,
      `
      process.env.DOCK_API_KEY = "test-key";
      process.env.ROBLOX_COOKIE = "test-cookie-not-a-real-credential";
      let selected, price = 0, writes = 0;
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith("https://api.docksys.xyz/")) return Response.json({status:200,data:{linked:true,discordId:"customer",robloxId:"123",lastVerifiedAt:null}});
        if (url === "https://users.roblox.com/v1/users/123") return Response.json({name:"TestBuyer"});
        if (url.startsWith("https://economy.roblox.com/v2/assets/")) {
          const asset = url.split("/").at(-2);
          assert.notEqual(asset, "111904184269048", "old package shirt remains reserved");
          assert.notEqual(asset, "111013421899423", "active order shirt remains reserved");
          selected = asset;
          return Response.json({Creator:{CreatorTargetId:Number(config.packages.paymentGroupId),CreatorType:"Group"},AssetTypeId:2,IsForSale:price>0,PriceInRobux:price,CollectibleItemId:"11111111-2222-3333-4444-555555555555"});
        }
        if (url === "https://itemconfiguration.roblox.com/v1/collectibles/11111111-2222-3333-4444-555555555555") {
          assert.equal(init.method,"PATCH");
          price = JSON.parse(init.body).priceInRobux;
          writes++;
          return Response.json({});
        }
        throw new Error("Unexpected mocked request: " + url);
      };
      async function click(customId, modal = false) {
        let response;
        const interaction = {id:"interaction",user:{id:"customer"},guildId:config.guildId,customId,
          inGuild:()=>true,isModalSubmit:()=>modal,isButton:()=>!modal,isRepliable:()=>true,
          deferReply:async()=>{},deferUpdate:async()=>{},reply:async p=>{response=p;},editReply:async p=>{response=p;},update:async p=>{response=p;},followUp:async p=>{response=p;},showModal:async p=>{response=p;},
          fields:{getStringSelectValues:()=>["personal"],getSelectedUsers:()=>undefined},
        };
        await handlePackageInteraction(interaction);
        return JSON.stringify(response);
      }
      const account = await click("pkg:buy:listed");
      const key = account.match(/pkg:account-yes:([0-9a-f]+)/)?.[1];
      assert.ok(key, account);
      assert.match(await click("pkg:account-yes:"+key), /Purchase Package/);
      assert.match(await click("pkg:purchase-form:"+key,true), /Payment Method/);
      const payment = await click("pkg:method-roblox:"+key);
      assert.match(payment, /Payment Required/);
      assert.match(payment, /pkg:paid:/);
      assert.equal(price,143);
      assert.equal(writes,1);
      assert.ok(selected);
    `,
    );
    const saved = JSON.parse(
      await readFile(path.join(directory, "packages.json"), "utf8"),
    );
    assert.deepEqual(saved.orders[old.id], old);
    const newOrders = Object.values(
      saved.orders as Record<
        string,
        { packageId: string; status: string; assetId: string }
      >,
    ).filter((order) => order.packageId === "listed");
    assert.equal(newOrders.length, 1);
    const newOrder = newOrders[0] as { status: string; assetId: string };
    assert.equal(newOrder.status, "awaiting-payment");
    assert.notEqual(newOrder.assetId, old.assetId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package manager protects other owners and active buyers, persists edits, replaces files and pauses or resumes a listing", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "rd-package-management-"));
  try {
    const initial = await fixture(directory);
    await writeFile(path.join(directory, "packages.json"), JSON.stringify({
      ...initial,
      orders: { ...initial.orders, priorSale: { id:"priorSale", packageId:"listed", status:"delivered", amount:143, transactionId:"prior-sale" } },
    }));
    run(directory, `
      const { readFile } = await import("node:fs/promises");
      const owner = "123456789012345678";
      const bot = "123456789012345680";
      const load = async () => JSON.parse(await readFile(projectPath("data", "packages.json"),"utf8"));
      let edits = [], deleted = 0, sends = [];
      const channel = {type:0,guildId:config.guildId,isTextBased:()=>true,isSendable:()=>true,messages:{fetch:async()=>({author:{id:bot},channel:{isThread:()=>false},edit:async p=>{edits.push(p);},delete:async()=>{deleted++;}})},send:async p=>{sends.push(p);return {id:"123456789012345699"};}};
      const client = {user:{id:bot},channels:{fetch:async()=>channel}};
      async function click(customId,{userId=owner,roles=[config.applications.packerAccessRole],modal=false,values={},uploads=[],select=false}={}){
        let response;
        const respond=async p=>{response=p;};
        await handlePackageInteraction({id:"test",user:{id:userId},member:{roles},client,guildId:config.guildId,customId,inGuild:()=>true,isModalSubmit:()=>modal,isButton:()=>!modal&&!select,isStringSelectMenu:()=>select,isRepliable:()=>true,values:["listed"],deferReply:async()=>{},deferUpdate:async()=>{},reply:respond,editReply:respond,update:respond,showModal:respond,fields:{getTextInputValue:key=>values[key],getUploadedFiles:()=>new Map(uploads.map((a,i)=>[i,a]))}});
        return JSON.stringify(response);
      }
      assert.match(await click("pkg:manage",{roles:[]}),/Only current packers/);
      assert.match(await click("pkg:manage-details:listed",{userId:"another"}),/only configure your own/);
      assert.match(await click("pkg:manage"),/Manage Your Packages/);
      const manager = await click("pkg:manage-select",{select:true});
      for(const text of ["Edit Details","Replace Showcase","Replace Delivery Files","Pause Listing"]) assert.ok(manager.includes(text),text);
      assert.match(await click("pkg:manage-details:listed"),/Edit Package/);
      await click("pkg:manage-details-form:listed",{modal:true,values:{title:"Updated Uniforms",product:"Uniform pack",price:"250",description:"Updated contents"}});
      let store=await load(); assert.equal(store.packages.listed.title,"Updated Uniforms"); assert.equal(store.packages.listed.price,250); assert.equal(store.orders.priorSale.packagePrice,100); assert.equal(store.orders.priorSale.packageTitle,"Uniforms"); assert.equal(edits.length,1); assert.match(JSON.stringify(edits[0].components),/Updated Uniforms/);
      globalThis.fetch = async () => new Response("n");
      await click("pkg:manage-showcase-form:listed",{modal:true,uploads:[{name:"showcase.png",size:1,contentType:"image/png",url:"https://cdn.discordapp.com/attachments/1/2/showcase.png"}]});
      await click("pkg:manage-delivery-form:listed",{modal:true,uploads:[{name:"new.zip",size:1,contentType:"application/zip",url:"https://cdn.discordapp.com/attachments/1/2/new.zip"}]});
      store=await load(); assert.match(store.packages.listed.showcaseFiles[0].name,/showcase.png/); assert.match(store.packages.listed.deliveryFiles[0].name,/new.zip/); assert.equal(await readFile(projectPath(store.packages.listed.deliveryFiles[0].path),"utf8"),"n");
      assert.doesNotMatch(JSON.stringify(edits.at(-1).components),/new.zip/); assert.equal(await readFile(projectPath("data/package-files/listed/private.zip"),"utf8"),"d");
      await click("pkg:manage-pause:listed"); store=await load(); assert.equal(store.packages.listed.paused,true); assert.equal(store.packages.listed.listingMessageId,undefined); assert.equal(deleted,1);
      assert.match(await click("pkg:buy:listed",{userId:"buyer"}),/temporarily unavailable/);
      await click("pkg:manage-resume:listed"); store=await load(); assert.equal(store.packages.listed.paused,false); assert.equal(store.packages.listed.listingMessageId,"123456789012345699"); assert.equal(sends.length,1); assert.doesNotMatch(JSON.stringify(sends[0].components),/RD_Footer/);
      assert.equal(store.packages.sold.status,"sold"); assert.equal(store.credits.customer,10);
    `);
    const updated=JSON.parse(await readFile(path.join(directory,"packages.json"),"utf8"));
    updated.orders.unpaid={id:"unpaid",packageId:"listed",status:"awaiting-payment"};
    await writeFile(path.join(directory,"packages.json"),JSON.stringify(updated));
    run(directory,`
      let reply;
      await handlePackageInteraction({id:"test",user:{id:"123456789012345678"},member:{roles:[config.applications.packerAccessRole]},guildId:config.guildId,customId:"pkg:manage-pause:listed",inGuild:()=>true,isModalSubmit:()=>false,isButton:()=>true,isRepliable:()=>true,reply:async p=>{reply=p;}});
      assert.match(JSON.stringify(reply),/unresolved payment or delivery/);
    `);
    const preserved=JSON.parse(await readFile(path.join(directory,"packages.json"),"utf8"));
    assert.equal(preserved.packages.listed.paused,false);
    assert.deepEqual(preserved.orders.unpaid,updated.orders.unpaid);
  } finally { await rm(directory,{recursive:true,force:true}); }
});
