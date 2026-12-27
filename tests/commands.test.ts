import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "discord.js";
import { config } from "../src/core/config.ts";
import { handlePrefixCommand } from "../src/features/commands.ts";

async function memberCount(boosts: number | null) {
  const messages: unknown[] = [];
  const guild = {
    memberCount: 5156,
    premiumSubscriptionCount: boosts,
    get members(): never {
      throw new Error("-mc must not access or fetch individual members");
    },
  };
  const message = {
    author: { bot: false },
    guildId: config.guildId,
    guild,
    content: "-mc",
    channel: {
      isSendable: () => true,
      send: async (payload: unknown) => {
        messages.push(payload);
      },
    },
  } as unknown as Message;
  await handlePrefixCommand(message, {});
  assert.equal(messages.length, 1);
  return JSON.stringify(messages[0]);
}

test("member count displays total boost subscriptions without counting boosters", async () => {
  const result = await memberCount(46);
  assert.match(result, /\*\*Members:\*\* 5,156/);
  assert.match(result, /\*\*Boosts:\*\* 46/);
  assert.doesNotMatch(result, /Boosters/);
});

test("member count distinguishes zero boosts from unavailable boost data", async () => {
  assert.match(await memberCount(0), /\*\*Boosts:\*\* 0/);
  assert.match(await memberCount(null), /\*\*Boosts:\*\* Unavailable/);
});
