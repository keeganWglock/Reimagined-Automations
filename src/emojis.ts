import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Guild, GuildEmoji } from "discord.js";
import { projectPath } from "./state.js";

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

export function emojiMention(emoji?: AppEmoji): string {
  return emoji ? `<:${emoji.name}:${emoji.id}>` : "";
}

export function componentEmoji(emoji?: AppEmoji): AppEmoji | undefined {
  return emoji ? { id: emoji.id, name: emoji.name } : undefined;
}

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

function toAppEmoji(emoji: GuildEmoji): AppEmoji {
  return {
    id: emoji.id,
    name: emoji.name ?? "emoji",
  };
}
