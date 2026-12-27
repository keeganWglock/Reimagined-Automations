/**
 * Purpose: Converts saved embed data to Discord messages and parses colors/emojis.
 * Edit: Edit output layout and parsing here; keep types.ts in sync.
 * Stability: Medium: malformed components can block publishing.
 * Data: No persistent data; receives saved embed records.
 * Debug: Check component limits, URLs, and emoji resolution after a render error.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  type APIEmbed,
  type Guild,
  type MessageActionRowComponentBuilder,
  type MessageCreateOptions,
  type MessageEditOptions,
} from "discord.js";
import type { EmbedBody, SavedEmbed, StoredEmoji } from "./types.js";

const buttonStyles = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
  link: ButtonStyle.Link,
} as const;

/** Convert stored embed fields to a Discord EmbedBuilder. */
export function buildEmbed(body: EmbedBody): EmbedBuilder | undefined {
  const embed = new EmbedBuilder();
  let used = false;

  if (body.title) {
    embed.setTitle(body.title);
    used = true;
  }
  if (body.description) {
    embed.setDescription(body.description);
    used = true;
  }
  if (body.url) {
    embed.setURL(body.url);
    used = true;
  }
  if (typeof body.color === "number") {
    embed.setColor(body.color);
    used = true;
  }
  if (body.authorName) {
    embed.setAuthor({
      name: body.authorName,
      iconURL: body.authorIconUrl,
      url: body.authorUrl,
    });
    used = true;
  }
  if (body.footerText) {
    embed.setFooter({
      text: body.footerText,
      iconURL: body.footerIconUrl,
    });
    used = true;
  }
  if (body.thumbnailUrl) {
    embed.setThumbnail(body.thumbnailUrl);
    used = true;
  }
  if (body.imageUrl) {
    embed.setImage(body.imageUrl);
    used = true;
  }
  if (body.timestamp) {
    embed.setTimestamp(new Date());
    used = true;
  }
  if (body.fields.length) {
    embed.addFields(body.fields);
    used = true;
  }

  return used ? embed : undefined;
}

/** Build the message payload for a saved embed and its optional components. */
export function buildPublishedPayload(
  record: SavedEmbed,
): MessageCreateOptions & MessageEditOptions {
  const embed = buildEmbed(record.embed);
  const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];

  for (let index = 0; index < record.buttons.length; index += 5) {
    const slice = record.buttons.slice(index, index + 5);
    rows.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        slice.map((button) => {
          const builder = new ButtonBuilder()
            .setLabel(button.label)
            .setStyle(buttonStyles[button.style]);
          if (button.emoji) {
            builder.setEmoji(toComponentEmoji(button.emoji));
          }
          if (button.style === "link") {
            builder.setURL(button.url ?? "https://discord.com");
          } else {
            builder.setCustomId(`eb:r:b:${record.id}:${button.id}`);
          }
          return builder;
        }),
      ),
    );
  }

  for (const select of record.selects) {
    if (!select.options.length) {
      continue;
    }
    rows.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`eb:r:s:${record.id}:${select.id}`)
          .setPlaceholder(select.placeholder)
          .addOptions(
            select.options.map((option) => ({
              label: option.label,
              value: option.value,
              description: option.description,
              emoji: option.emoji ? toComponentEmoji(option.emoji) : undefined,
            })),
          ),
      ),
    );
  }

  return {
    content: record.content || undefined,
    embeds: embed ? [embed] : [],
    components: rows,
  };
}

/** Validate and parse a six-digit hex color; blank input means no color. */
export function parseColor(input: string): number | undefined {
  const value = input.trim().replace(/^#/, "");
  if (!value) {
    return undefined;
  }
  if (!/^[0-9a-fA-F]{6}$/.test(value)) {
    throw new Error("Color must be a 6-digit hex value, like 74ACE0.");
  }
  return Number.parseInt(value, 16);
}

/** Accept custom emoji markup, a guild emoji name, or a Unicode emoji. */
export function parseStoredEmoji(
  raw: string | undefined,
  guild: Guild | null,
): StoredEmoji | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }

  // An explicit Discord custom-emoji mention already contains its name and ID.
  const custom = /^<(a?):(\w+):(\d+)>$/.exec(value);
  if (custom?.[2] && custom[3]) {
    return {
      animated: Boolean(custom[1]),
      name: custom[2],
      id: custom[3],
    };
  }

  // A :name: or bare name must resolve to an emoji in this guild.
  const wrappedName = /^:(\w+):$/.exec(value)?.[1];
  const named = wrappedName ?? (/^\w+$/.test(value) ? value : undefined);
  if (named && guild) {
    const found = guild.emojis.cache.find((emoji) => emoji.name === named);
    if (found?.name) {
      return {
        id: found.id,
        name: found.name,
        animated: found.animated,
      };
    }
  }

  // Other text is treated as a Unicode emoji; no guild lookup is needed.
  if (!named) {
    return { name: value };
  }

  // Named emoji error: keep the invalid value out of saved embed components.
  throw new Error(`Could not find an emoji named ${named}.`);
}

/** Copy a Discord API embed into the editable stored-body shape. */
export function embedToBody(embed: APIEmbed): EmbedBody {
  return {
    title: embed.title,
    description: embed.description,
    url: embed.url,
    color: embed.color,
    authorName: embed.author?.name,
    authorIconUrl: embed.author?.icon_url,
    authorUrl: embed.author?.url,
    footerText: embed.footer?.text,
    footerIconUrl: embed.footer?.icon_url,
    thumbnailUrl: embed.thumbnail?.url,
    imageUrl: embed.image?.url,
    timestamp: Boolean(embed.timestamp),
    fields: (embed.fields ?? []).map((field) => ({
      name: field.name,
      value: field.value,
      inline: Boolean(field.inline),
    })),
  };
}

/** Convert a stored emoji to the shape Discord components accept. */
function toComponentEmoji(emoji: StoredEmoji) {
  return emoji.id
    ? { id: emoji.id, name: emoji.name, animated: emoji.animated }
    : { name: emoji.name };
}
