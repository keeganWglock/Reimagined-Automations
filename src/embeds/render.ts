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

export function buildPublishedPayload(record: SavedEmbed): MessageCreateOptions & MessageEditOptions {
  const embed = buildEmbed(record.embed);
  const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];

  for (let index = 0; index < record.buttons.length; index += 5) {
    const slice = record.buttons.slice(index, index + 5);
    rows.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        slice.map((button) => {
          const builder = new ButtonBuilder().setLabel(button.label).setStyle(buttonStyles[button.style]);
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

export function parseStoredEmoji(raw: string | undefined, guild: Guild | null): StoredEmoji | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }

  const custom = value.match(/^<(a)?:([a-zA-Z0-9_]+):(\d+)>$/);
  if (custom) {
    return {
      animated: Boolean(custom[1]),
      name: custom[2],
      id: custom[3],
    };
  }

  const named = value.match(/^:([a-zA-Z0-9_]+):$/)?.[1] ?? (/^[a-zA-Z0-9_]+$/.test(value) ? value : undefined);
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

  if (!named) {
    return { name: value };
  }

  throw new Error(`Could not find an emoji named ${named}.`);
}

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

function toComponentEmoji(emoji: StoredEmoji) {
  return emoji.id
    ? { id: emoji.id, name: emoji.name, animated: emoji.animated }
    : { name: emoji.name };
}
