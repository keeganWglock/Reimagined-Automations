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

export function buildNoticeContainer(options: {
  title?: string;
  body: string;
  footer?: string;
  buttons?: ButtonBuilder[];
}): ContainerBuilder {
  const container = new ContainerBuilder().clearAccentColor();

  if (options.title) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`**${options.title}**`),
    );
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
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${options.footer}`),
    );
  }

  return container;
}

export function ephemeralContainerReply(options: {
  title?: string;
  body: string;
  footer?: string;
  buttons?: ButtonBuilder[];
}): InteractionReplyOptions {
  return {
    flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2],
    components: [buildNoticeContainer(options)],
  };
}

export function ephemeralContainerEdit(options: {
  title?: string;
  body: string;
  footer?: string;
  buttons?: ButtonBuilder[];
}): InteractionEditReplyOptions {
  return {
    flags: [MessageFlags.IsComponentsV2],
    components: [buildNoticeContainer(options)],
  };
}
