import assert from "node:assert/strict";
import { test } from "node:test";
import type { Guild } from "discord.js";
import { parseStoredEmoji } from "../src/embeds/render.ts";

test("embed emoji parser accepts custom, named, and Unicode emoji", () => {
  const guild = {
    emojis: {
      cache: {
        find: (predicate: (emoji: { id: string; name: string; animated: boolean }) => boolean) => {
          const emoji = { id: "123456789012345678", name: "wave", animated: false };
          return predicate(emoji) ? emoji : undefined;
        },
      },
    },
  } as unknown as Guild;

  assert.deepEqual(parseStoredEmoji("<a:wave:123456789012345678>", null), {
    animated: true,
    name: "wave",
    id: "123456789012345678",
  });
  assert.deepEqual(parseStoredEmoji(":wave:", guild), {
    id: "123456789012345678",
    name: "wave",
    animated: false,
  });
  assert.deepEqual(parseStoredEmoji("😀", null), { name: "😀" });
  assert.throws(
    () => parseStoredEmoji("missing_name", guild),
    /Could not find an emoji named missing_name/,
  );
});
