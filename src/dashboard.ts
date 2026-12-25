import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  type GuildTextBasedChannel,
  type Message,
  type SendableChannels,
} from "discord.js";
import { config } from "./config.js";
import { componentEmoji, emojiMention, type EmojiMap } from "./emojis.js";
import { projectPath } from "./state.js";

export const dashboardIds = {
  support: "rd:dash:support",
  careers: "rd:dash:careers",
  index: "rd:dash:index",
} as const;

const bannerName = "dashboard-banner.png";

export const informationIndex = {
  regulations: {
    label: "Regulations",
    description: "View the server regulations.",
    emoji: "clipboard",
  },
  terms: {
    label: "Terms Of Service",
    description: "View the Terms of Service.",
    emoji: "tos",
  },
  privacy: {
    label: "Privacy Policy",
    description: "View the Privacy Policy.",
    emoji: "info",
  },
} as const;

export function buildDashboardPayload(emojis: EmojiMap) {
  const banner = new AttachmentBuilder(projectPath(config.assets.dashboardBanner), {
    name: bannerName,
  });

  const brandEmoji = emojiMention(emojis.reimagined);
  const welcome = `Welcome to **${config.brand.name}**. We create custom design work and focus on bringing your imagination to life.`;

  const container = new ContainerBuilder()
    .clearAccentColor()
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(`attachment://${bannerName}`)
          .setDescription(`${config.brand.name} dashboard`),
      ),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        brandEmoji ? `${brandEmoji} ${welcome}` : welcome,
      ),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        withEmoji(
          new ButtonBuilder()
            .setCustomId(dashboardIds.support)
            .setLabel("Contact Support")
            .setStyle(ButtonStyle.Primary),
          emojis.support,
        ),
        withEmoji(
          new ButtonBuilder()
            .setCustomId(dashboardIds.careers)
            .setLabel("Careers")
            .setStyle(ButtonStyle.Secondary),
          emojis.careers,
        ),
        withEmoji(
          new ButtonBuilder()
            .setLabel("Roblox Group")
            .setStyle(ButtonStyle.Link)
            .setURL(config.links.robloxGroup),
          emojis.personnel,
        ),
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(dashboardIds.index)
          .setPlaceholder("Information Index")
          .addOptions(
            Object.entries(informationIndex).map(([value, item]) => {
              const emoji = componentEmoji(emojis[item.emoji]);
              return {
                label: item.label,
                description: item.description,
                value,
                ...(emoji ? { emoji } : {}),
              };
            }),
          ),
      ),
    );

  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files: [banner],
  };
}

export async function publishDashboard(
  channel: SendableChannels,
  emojis: EmojiMap,
): Promise<Message> {
  return channel.send(buildDashboardPayload(emojis));
}

export async function refreshDashboard(
  channel: GuildTextBasedChannel,
  emojis: EmojiMap,
  messageId?: string,
): Promise<Message> {
  if (messageId) {
    try {
      const existing = await channel.messages.fetch(messageId);
      return existing.edit(buildDashboardPayload(emojis));
    } catch {
      // The saved message is gone, so post a replacement.
    }
  }

  return publishDashboard(channel, emojis);
}

export async function resetDashboardSelect(message: Message, emojis: EmojiMap): Promise<void> {
  await message.edit(buildDashboardPayload(emojis));
}

function withEmoji(button: ButtonBuilder, emoji?: EmojiMap[keyof EmojiMap]) {
  const resolved = componentEmoji(emoji);
  return resolved ? button.setEmoji(resolved) : button;
}
