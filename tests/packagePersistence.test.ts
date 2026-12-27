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
