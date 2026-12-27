/**
 * Purpose: Defines custom emoji names and synchronizes emoji assets with the guild.
 * Edit: Add names to emojiNames and matching files under assets/emojis.
 * Stability: Medium: sync can change guild emojis at startup.
 * Data: assets/emojis/ and synced IDs in data/state.json.
 * Debug: Check missing file or guild emoji capacity when sync fails.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Guild, GuildEmoji } from "discord.js";
import { projectPath } from "./state.js";

// Add a name here and a matching PNG in assets/emojis to sync a new custom emoji.
export const emojiNames = [
  "document",
  "clipboard",
  "tos",
  "announcement",
  "celebration",
  "info",
  "dashboard",
  "code",
  "gift",
  "purchase",
  "package",
  "ticket",
  "support",
  "design",
  "branding",
  "clothing",
  "liveries",
  "graphics",
  "personnel",
  "booster",
  "globe",
  "affiliate",
  "careers",
  "payment",
  "review",
  "approved",
  "denied",
  "warning",
  "order",
  "queue",
  "pending",
  "inprogress",
  "revision",
  "portfolio",
  "palette",
  "attachment",
  "preview",
  "quality",
  "delivery",
  "download",
  "contact",
  "settings",
  "pricing",
] as const;

export type EmojiName = (typeof emojiNames)[number] | "reimagined";

export type AppEmoji = {
  id: string;
  name: string;
};

export type EmojiMap = Partial<Record<EmojiName, AppEmoji>>;

const emojiDir = projectPath("assets", "emojis");

/** Format a synced custom emoji for use in Discord message text. */
export function emojiMention(emoji?: AppEmoji): string {
  return emoji ? `<:${emoji.name}:${emoji.id}>` : "";
}

/** Return the emoji data accepted by Discord button and select components. */
export function componentEmoji(emoji?: AppEmoji): AppEmoji | undefined {
  return emoji ? { id: emoji.id, name: emoji.name } : undefined;
}

/** Upload missing local emoji files and return the guild emoji lookup map. */
export async function syncGuildEmojis(guild: Guild): Promise<EmojiMap> {
  await guild.emojis.fetch();

  const files = new Set(
    (await readdir(emojiDir))
      .filter((file) => file.endsWith(".png"))
      .map((file) => path.parse(file).name),
  );

  const uploaded: EmojiMap = {};
  const brandEmoji = guild.emojis.cache.find((emoji) => emoji.name === "reimagined");
  if (brandEmoji) {
    uploaded.reimagined = toAppEmoji(brandEmoji);
  } else {
    console.error("Missing existing emoji :reimagined:");
  }

  for (const name of emojiNames) {
    if (!files.has(name)) {
      console.error(`Missing emoji file for ${name}`);
      continue;
    }

    const existing = guild.emojis.cache.find((emoji) => emoji.name === name);
    if (existing) {
      uploaded[name] = toAppEmoji(existing);
      continue;
    }

    const attachment = await readFile(path.join(emojiDir, `${name}.png`));
    const created = await guild.emojis.create({
      attachment,
      name,
      reason: "Upload Reimagined Designs white emoji pack",
    });
    uploaded[name] = toAppEmoji(created);
    console.log(`Uploaded emoji :${name}:`);
  }

  return uploaded;
}

/** Keep only the emoji fields used by the rest of the bot. */
function toAppEmoji(emoji: GuildEmoji): AppEmoji {
  return {
    id: emoji.id,
    name: emoji.name ?? "emoji",
  };
}
