import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType } from "discord.js";
import { config } from "../src/core/config.js";
const dir = await mkdtemp(path.join(tmpdir(), "rd-portfolios-"));
const prior = process.env.REIMAGINED_DATA_DIR;
process.env.REIMAGINED_DATA_DIR = dir;
const {
  ensurePortfolio,
  removePortfolio,
  handlePortfolioMessage,
  portfolioTags,
  portfolioTitle,
  portfolioAllowed,
  portfolioCommands,
} = await import("../src/features/portfolios.js");
if (prior === undefined) delete process.env.REIMAGINED_DATA_DIR;
else process.env.REIMAGINED_DATA_DIR = prior;
after(() => rm(dir, { recursive: true, force: true }));
const owner = "100000000000000001",
  stranger = "100000000000000002",
  threadId = "100000000000000003";
const member = {
  id: owner,
  guild: { id: config.guildId },
  user: { bot: false },
  displayName: "Keegan",
};
let creates = 0,
  deletes = 0,
  exists = false,
  allow = true;
let payload:
  | {
      name: string;
      appliedTags: string[];
      message: { files: unknown[]; content?: string };
    }
  | undefined;
const thread = {
  id: threadId,
  isThread: () => true,
  parentId: config.channels.portfolios,
  guildId: config.guildId,
  delete: async () => {
    deletes++;
    exists = false;
  },
};
const forum = {
  type: ChannelType.GuildForum,
  guildId: config.guildId,
  availableTags: Object.values(config.portfolios.tags).map((id) => ({ id })),
  guild: { members: { fetchMe: async () => ({}) } },
  permissionsFor: () => ({ has: () => allow }),
  threads: {
    create: async (p: NonNullable<typeof payload>) => {
      creates++;
      exists = true;
      payload = p;
      return thread;
    },
  },
};
const client = {
  channels: {
    fetch: async (id: string) =>
      id === config.channels.portfolios ? forum : exists ? thread : null,
  },
};
test("portfolio command uses four required boolean fields and executive-only access", () => {
  const create = portfolioCommands[0]!.options?.[0];
  assert.equal(create?.name, "create");
  assert.equal(portfolioCommands[0]!.options?.[1]?.name, "remove");
  assert.match(JSON.stringify(create), /"name":"liveries"/);
  assert.deepEqual(portfolioTags(["Liveries", "Development", "Liveries"]), [
    config.portfolios.tags.Liveries,
    config.portfolios.tags.Development,
  ]);
  assert.deepEqual(portfolioTags([]), []);
  assert.equal(portfolioTitle("Keegan"), "Keegan's Portfolio");
  assert.equal(
    portfolioAllowed({
      guildId: config.guildId,
      member: { roles: [config.roles.executivesBoard] },
    } as never),
    true,
  );
  assert.equal(
    portfolioAllowed({
      guildId: config.guildId,
      member: { roles: [config.roles.manager] },
    } as never),
    false,
  );
});
test("portfolio creation serializes concurrent requests, persists ownership and attaches local banner", async () => {
  const result = await Promise.all([
    ensurePortfolio(client as never, member as never, ["Liveries", "Graphics"]),
    ensurePortfolio(client as never, member as never, ["Liveries", "Graphics"]),
  ]);
  assert.deepEqual(result, [threadId, threadId]);
  assert.equal(creates, 1);
  assert.equal(payload?.name, "Keegan's Portfolio");
  assert.deepEqual(payload?.appliedTags, [
    config.portfolios.tags.Liveries,
    config.portfolios.tags.Graphics,
  ]);
  assert.match(JSON.stringify(payload?.message.files), /RD_Portfolio.webp/);
  assert.equal(payload?.message.content, undefined);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(dir, "portfolios.json"), "utf8")),
    { [owner]: { threadId, ownerId: owner } },
  );
});
test("only owner and bot messages remain in managed portfolios; other threads are untouched", async () => {
  let removed = 0;
  const msg = (
    author: string,
    channelId = threadId,
    parentId: string = config.channels.portfolios,
  ) =>
    ({
      guildId: config.guildId,
      channelId,
      channel: { isThread: () => true, parentId },
      author: { id: author },
      client: { user: { id: "bot" } },
      delete: async () => {
        removed++;
      },
    }) as never;
  assert.equal(await handlePortfolioMessage(msg(owner)), true);
  assert.equal(await handlePortfolioMessage(msg("bot")), true);
  assert.equal(removed, 0);
  assert.equal(await handlePortfolioMessage(msg(stranger)), true);
  assert.equal(removed, 1);
  assert.equal(await handlePortfolioMessage(msg(stranger, "another")), false);
  assert.equal(
    await handlePortfolioMessage(msg(stranger, threadId, "another")),
    false,
  );
  assert.equal(removed, 1);
});
test("portfolio removal deletes only the saved post; insufficient permissions prevent creation", async () => {
  assert.equal(await removePortfolio(client as never, stranger), false);
  assert.equal(deletes, 0);
  assert.equal(await removePortfolio(client as never, owner), true);
  assert.equal(deletes, 1);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(dir, "portfolios.json"), "utf8")),
    {},
  );
  allow = false;
  await assert.rejects(
    ensurePortfolio(client as never, member as never, []),
    /permissions/,
  );
  assert.equal(creates, 1);
});
