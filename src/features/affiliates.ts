/**
 * Purpose: Builds and publishes the affiliate panel.
 * Edit: Edit affiliateListings in core/config.ts; change layout here.
 * Stability: Medium: panel publishing edits a live message.
 * Data: Affiliate message ID in data/state.json; listings in core/config.ts.
 * Debug: Check destination permissions and saved message ID if refresh fails.
 */
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder,
  type GuildTextBasedChannel,
  type Message,
  type SendableChannels,
} from "discord.js";
import { appendFooter, footerFile } from "../core/branding.js";
import { affiliateListings, config } from "../core/config.js";
import { type EmojiMap } from "../core/emojis.js";
import { projectPath } from "../core/state.js";

const bannerName = "RD_Affiliates.webp";

/** Build the affiliate panel from configured listings and images. */
export function buildAffiliatesPayload(emojis: EmojiMap) {
  const files = [
    new AttachmentBuilder(projectPath(config.assets.affiliatesBanner), {
      name: bannerName,
    }),
  ];

  const container = new ContainerBuilder()
    .clearAccentColor()
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(`attachment://${bannerName}`)
          .setDescription(`${config.brand.name} affiliations`),
      ),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          "Explore the **Reimagined Designs Affiliate Program!** Here, you'll find everything you need to know about **becoming an affiliate**, our eligibility requirements, and our current partnerships.",
          "",
          "*We encourage you to check out the amazing communities we proudly partner with!*",
        ].join("\n"),
      ),
    );

  // Arizona is no longer an active affiliate. Keep the main panel and any other listings.
  const activeListings = affiliateListings.filter(
    (listing) => listing.name.trim().toLowerCase() !== "arizona state roleplay",
  );
  if (activeListings.length === 0) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
      )
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          "There are no affiliations listed right now. New partners will appear here once they are confirmed.",
        ),
      );
  } else {
    for (const listing of activeListings) {
      container.addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
      );

      const details = [`## ${listing.name}`, listing.description].join("\n");
      const iconName = listing.iconFile
        ? `${listing.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`
        : undefined;
      const iconUrl = iconName ? `attachment://${iconName}` : listing.iconUrl;

      if (listing.iconFile && iconName) {
        files.push(
          new AttachmentBuilder(projectPath(listing.iconFile), {
            name: iconName,
          }),
        );
      }

      if (iconUrl) {
        container.addSectionComponents(
          new SectionBuilder()
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(details))
            .setThumbnailAccessory(
              new ThumbnailBuilder().setURL(iconUrl).setDescription(`${listing.name} icon`),
            ),
        );
      } else {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(details));
      }

      const joinButton = new ButtonBuilder()
        .setLabel(`${listing.name} - Join`)
        .setStyle(ButtonStyle.Link)
        .setURL(listing.inviteUrl);
      if (emojis.affiliate) {
        joinButton.setEmoji({ id: emojis.affiliate.id, name: emojis.affiliate.name });
      }

      container.addActionRowComponents(
        new ActionRowBuilder<ButtonBuilder>().addComponents(joinButton),
      );
    }
  }

  container
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `-# Want to partner with **${config.brand.name}**? Reach management through <#${config.channels.dashboard}>.`,
      ),
    );

  appendFooter(container);
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files: [...files, footerFile()],
  };
}

/** Post a new affiliate panel. */
export async function publishAffiliatesPanel(
  channel: SendableChannels,
  emojis: EmojiMap,
): Promise<Message> {
  return channel.send(buildAffiliatesPayload(emojis));
}

/** Edit the saved affiliate panel or post a replacement. */
export async function refreshAffiliatesPanel(
  channel: GuildTextBasedChannel,
  emojis: EmojiMap,
  messageId?: string,
): Promise<Message> {
  if (messageId) {
    try {
      const existing = await channel.messages.fetch(messageId);
      return await existing.edit({ ...buildAffiliatesPayload(emojis), attachments: [] });
    } catch {
      // The saved message is gone, so post a replacement.
    }
  }

  return publishAffiliatesPanel(channel, emojis);
}