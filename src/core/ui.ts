/**
 * Purpose: Builds reusable Discord notice containers and ephemeral responses.
 * Edit: Adjust shared notice layout or response flags here.
 * Stability: Low: presentation helpers; review Discord component limits.
 * Data: No persistent data.
 * Debug: Inspect component JSON when Discord rejects an ephemeral layout.
 */
import {
  ActionRowBuilder,
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  type ButtonBuilder,
  type InteractionEditReplyOptions,
  type InteractionReplyOptions,
  type MessageActionRowComponentBuilder,
} from "discord.js";

import { appendFooter, footerFile } from "./branding.js";

/** Build the shared Components V2 notice layout from title, body, and optional actions. */
export function buildNoticeContainer(options: {
  title?: string;
  body: string;
  footer?: string;
  buttons?: ButtonBuilder[];
}): ContainerBuilder {
  const container = new ContainerBuilder().clearAccentColor();

  if (options.title) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${options.title}**`));
  }

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(options.body));

  if (options.buttons?.length) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(options.buttons),
      );
  }

  if (options.footer) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${options.footer}`));
  }

  return container;
}

/** Wrap a notice as a private initial interaction response. */
export function ephemeralContainerReply(options: {
  title?: string;
  body: string;
  footer?: string;
  buttons?: ButtonBuilder[];
}): InteractionReplyOptions {
  return {
    flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2],
    components: [appendFooter(buildNoticeContainer(options))],
    files: [footerFile()],
  };
}

/** Wrap a notice for editing an already deferred private response. */
export function ephemeralContainerEdit(options: {
  title?: string;
  body: string;
  footer?: string;
  buttons?: ButtonBuilder[];
}): InteractionEditReplyOptions {
  return {
    flags: [MessageFlags.IsComponentsV2],
    components: [appendFooter(buildNoticeContainer(options))],
    files: [footerFile()],
    attachments: [],
  };
}
