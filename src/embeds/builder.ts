/**
 * Purpose: Handles the interactive embed editor and published embed components.
 * Edit: Add editor controls and handlers here; data types and rendering live beside it.
 * Stability: High: large interaction router with persistence effects.
 * Data: data/embeds.json plus posted Discord messages.
 * Debug: Check customId, stored embed ID, and editor permissions.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  REST,
  Routes,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Interaction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { config } from "../core/config.js";
import { debugEvent } from "../core/debug.js";
import { ephemeralContainerReply } from "../core/ui.js";
import { createId } from "./ids.js";
import { buildPublishedPayload, parseColor, parseStoredEmoji } from "./render.js";
import { deleteEmbed, findEmbedByName, getEmbed, listEmbeds, saveEmbed } from "./store.js";
import { emptyEmbed, type EmbedReply, type SavedEmbed } from "./types.js";

const pendingCreates = new Map<string, SavedEmbed>();

/** Read a required segment from one of this module's custom component IDs. */
function idPart(parts: string[], index: number): string {
  const value = parts[index];
  if (!value) throw new Error("This embed control has an invalid ID. Reopen the editor.");
  return value;
}

const editorRoleIds: string[] = [
  config.roles.executive,
  config.roles.coExecutive,
  config.roles.executivesBoard,
];

// ── Command registration and editor routing ──────────────────────────────────
// Slash commands exposed by the saved embed editor.
export const embedCommands = [
  new SlashCommandBuilder()
    .setName("embed")
    .setDescription("Create and edit embeds.")
    .addSubcommand((command) => command.setName("create").setDescription("Create an embed."))
    .addSubcommand((command) =>
      command
        .setName("edit")
        .setDescription("Edit a saved embed.")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("Embed name")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((command) => command.setName("list").setDescription("List saved embeds."))
    .addSubcommand((command) =>
      command
        .setName("delete")
        .setDescription("Delete a saved embed.")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("Embed name")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    ),
].map((command) => command.toJSON());

/** Register the embed editor slash commands with the configured guild. */
export async function registerEmbedCommands(
  token: string,
  clientId: string,
  additionalCommands: (typeof embedCommands)[number][] = [],
): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(Routes.applicationGuildCommands(clientId, config.guildId), {
    body: [...embedCommands, ...additionalCommands],
  });
}

/** Detect whether this interaction belongs to the embed editor. */
export function isEmbedInteraction(interaction: Interaction): boolean {
  if (interaction.isChatInputCommand() || interaction.isAutocomplete()) {
    return interaction.commandName === "embed";
  }
  if (interaction.isButton() || interaction.isAnySelectMenu() || interaction.isModalSubmit()) {
    return interaction.customId.startsWith("eb:");
  }
  return false;
}

/** Route editor commands, modals, buttons, and selectors to their handlers. */
export async function handleEmbedInteraction(interaction: Interaction): Promise<void> {
  debugEvent("embed", "interaction_received", {
    interactionId: interaction.id,
    userId: interaction.user.id,
    phase: interaction.isChatInputCommand()
      ? "command"
      : interaction.isAutocomplete()
        ? "autocomplete"
        : interaction.isModalSubmit()
          ? "modal"
          : interaction.isButton()
            ? "button"
            : "select",
  });
  if (interaction.isAutocomplete()) {
    await handleAutocomplete(interaction);
    return;
  }

  const publishedReply =
    (interaction.isButton() || interaction.isStringSelectMenu()) &&
    interaction.customId.startsWith("eb:r:");

  if (!publishedReply && !(await assertEditor(interaction))) {
    return;
  }

  if (interaction.isChatInputCommand()) {
    await handleCommand(interaction);
    return;
  }
  if (interaction.isModalSubmit()) {
    await handleModal(interaction);
    return;
  }
  if (interaction.isChannelSelectMenu()) {
    await handleChannelSelect(interaction);
    return;
  }
  if (interaction.isStringSelectMenu()) {
    await handleStringSelect(interaction);
    return;
  }
  if (interaction.isButton()) {
    await handleButton(interaction);
  }
}

// ── Editor commands and input forms ───────────────────────────────────────────
/** Start an embed editor action from a slash command. */
async function handleCommand(interaction: ChatInputCommandInteraction) {
  const subcommand = interaction.options.getSubcommand();

  if (subcommand === "create") {
    const record: SavedEmbed = {
      id: createId(),
      name: "Untitled",
      createdBy: interaction.user.id,
      updatedAt: new Date().toISOString(),
      embed: emptyEmbed(),
      buttons: [],
      selects: [],
    };
    pendingCreates.set(record.id, record);
    await interaction.showModal(embedModal(record));
    return;
  }

  if (subcommand === "list") {
    const embeds = await listEmbeds();
    const body = embeds.length
      ? embeds.map((embed) => `**${embed.embed.title || embed.name}**`).join("\n")
      : "No embeds yet. Use `/embed create`.";
    await interaction.reply(ephemeralContainerReply({ title: "Saved Embeds", body }));
    return;
  }

  const record = await findEmbedByName(interaction.options.getString("name", true));
  if (!record) {
    await interaction.reply(
      ephemeralContainerReply({
        title: "Embed not found",
        body: "No saved embed matches that name.",
      }),
    );
    return;
  }

  if (subcommand === "edit") {
    await interaction.reply(panelReply(record));
    return;
  }

  if (subcommand === "delete") {
    await removePostedMessage(interaction, record);
    await deleteEmbed(record.id);
    await interaction.reply(
      ephemeralContainerReply({
        title: "Deleted",
        body: `**${record.embed.title || record.name}** was deleted.`,
      }),
    );
  }
}

/** Offer saved embed names while a command is being typed. */
async function handleAutocomplete(interaction: AutocompleteInteraction) {
  if (!(await isEditor(interaction))) {
    await interaction.respond([]);
    return;
  }

  const focused = interaction.options.getFocused().toLowerCase();
  const embeds = await listEmbeds();
  await interaction.respond(
    embeds
      .filter((embed) => {
        const label = (embed.embed.title || embed.name).toLowerCase();
        return label.includes(focused) || embed.id.includes(focused);
      })
      .slice(0, 25)
      .map((embed) => ({
        name: (embed.embed.title || embed.name).slice(0, 100),
        value: embed.id,
      })),
  );
}

/** Save fields submitted from an editor form. */
async function handleModal(interaction: ModalSubmitInteraction) {
  const parts = interaction.customId.split(":");
  const embedId = idPart(parts, 2);
  const action = idPart(parts, 3);
  const record = (await getEmbed(embedId)) ?? pendingCreates.get(embedId);
  if (!record) {
    await interaction.reply(
      ephemeralContainerReply({ title: "Embed Builder", body: "That embed is no longer saved." }),
    );
    return;
  }

  try {
    if (action === "embed") {
      const title = interaction.fields.getTextInputValue("title").trim();
      record.embed.title = title;
      record.name = title;
      record.embed.description = optional(interaction.fields.getTextInputValue("description"));
      const color = interaction.fields.getTextInputValue("color").trim();
      record.embed.color = color ? parseColor(color) : undefined;
      record.embed.imageUrl = optional(interaction.fields.getTextInputValue("image"));
    }

    if (action === "button") {
      if (record.buttons.length >= 25) {
        throw new Error("This embed already has 25 buttons.");
      }
      const target = interaction.fields.getTextInputValue("target").trim();
      const isLink = looksLikeUrl(target);
      record.buttons.push({
        id: createId(),
        label: interaction.fields.getTextInputValue("label").trim(),
        style: isLink ? "link" : "secondary",
        emoji: parseStoredEmoji(interaction.fields.getTextInputValue("emoji"), interaction.guild),
        url: isLink ? normalizeUrl(target) : undefined,
        reply: isLink ? undefined : { content: target, ephemeral: true },
      });
    }

    pendingCreates.delete(record.id);
    const saved = await saveEmbed(record);
    await syncPostedMessage(interaction, saved);

    if (interaction.isFromMessage()) {
      await interaction.update(panelUpdate(saved));
      return;
    }
    await interaction.reply(panelReply(saved));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save that.";
    await interaction.reply(ephemeralContainerReply({ title: "Could not save", body: message }));
  }
}

/** Apply an editor button action to the current saved embed. */
async function handleButton(interaction: ButtonInteraction) {
  const parts = interaction.customId.split(":");
  if (parts[1] === "r") {
    await handlePublishedButton(interaction, idPart(parts, 3), idPart(parts, 4));
    return;
  }

  const record = await getEmbed(idPart(parts, 3));
  if (!record) {
    await interaction.reply(
      ephemeralContainerReply({ title: "Embed Builder", body: "That embed is no longer saved." }),
    );
    return;
  }

  if (parts[2] === "edit") {
    await interaction.showModal(embedModal(record));
    return;
  }

  if (parts[2] === "btn") {
    await interaction.showModal(
      modal(`eb:m:${record.id}:button`, "Add Button", [
        input("label", "Button text", true, 80),
        input("emoji", "Emoji (optional)", false, 100),
        input("target", "Reply text, or a link", true, 1000, true),
      ]),
    );
    return;
  }

  if (parts[2] === "post") {
    const panel = panelReply(record);
    const editor = panel.components[0];
    if (!editor) throw new Error("Could not build the embed editor panel.");
    editor.addActionRowComponents(
      new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
        new ChannelSelectMenuBuilder()
          .setCustomId(`eb:b:ch:${record.id}`)
          .setPlaceholder("Choose a channel")
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      ),
    );
    await interaction.update({
      flags: [MessageFlags.IsComponentsV2],
      components: panel.components,
    });
  }
}

/** Apply a selected embed editor option. */
async function handleStringSelect(interaction: StringSelectMenuInteraction) {
  const parts = interaction.customId.split(":");
  if (parts[1] === "r") {
    await handlePublishedSelect(interaction, idPart(parts, 3), idPart(parts, 4));
    return;
  }

  const record = await getEmbed(idPart(parts, 3));
  if (!record) {
    await interaction.reply(
      ephemeralContainerReply({ title: "Embed Builder", body: "That embed is no longer saved." }),
    );
    return;
  }

  record.buttons = record.buttons.filter((button) => button.id !== interaction.values[0]);
  const saved = await saveEmbed(record);
  await syncPostedMessage(interaction, saved);
  await interaction.update(panelUpdate(saved));
}

/** Choose the channel where the embed will be posted. */
async function handleChannelSelect(interaction: ChannelSelectMenuInteraction) {
  const record = await getEmbed(idPart(interaction.customId.split(":"), 3));
  if (!record) {
    await interaction.reply(
      ephemeralContainerReply({ title: "Embed Builder", body: "That embed is no longer saved." }),
    );
    return;
  }

  const channelId = interaction.values[0];
  const channel = channelId ? await interaction.guild?.channels.fetch(channelId) : null;
  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    await interaction.reply(
      ephemeralContainerReply({ title: "Invalid channel", body: "Choose a text channel." }),
    );
    return;
  }

  if (!record.embed.title && !record.embed.description && !record.buttons.length) {
    await interaction.update(panelUpdate(record));
    await interaction.followUp(
      ephemeralContainerReply({
        title: "Nothing to post",
        body: "Add a title or description first.",
      }),
    );
    return;
  }

  if (record.channelId && record.messageId) {
    await removePostedMessage(interaction, record);
  }

  const message = await channel.send(buildPublishedPayload(record));
  record.channelId = channel.id;
  record.messageId = message.id;
  const saved = await saveEmbed(record);
  await interaction.update(panelUpdate(saved));
}

/** Process a button on an already published embed. */
async function handlePublishedButton(
  interaction: ButtonInteraction,
  embedId: string,
  buttonId: string,
) {
  const record = await getEmbed(embedId);
  const button = record?.buttons.find((item) => item.id === buttonId);
  if (!button?.reply) {
    await interaction.reply(
      ephemeralContainerReply({
        title: "Unavailable",
        body: "This button is no longer configured.",
      }),
    );
    return;
  }
  await sendStoredReply(interaction, button.reply);
}

/** Process a selector on an already published embed. */
async function handlePublishedSelect(
  interaction: StringSelectMenuInteraction,
  embedId: string,
  selectId: string,
) {
  const record = await getEmbed(embedId);
  const select = record?.selects.find((item) => item.id === selectId);
  const option = select?.options.find((item) => item.value === interaction.values[0]);
  if (!option) {
    await interaction.reply(
      ephemeralContainerReply({
        title: "Unavailable",
        body: "This option is no longer configured.",
      }),
    );
    return;
  }
  await sendStoredReply(interaction, option.reply);
}

/** Send the reply configured for a published component. */
async function sendStoredReply(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  reply: EmbedReply,
) {
  await interaction.reply({
    content: reply.content || "Done.",
    ephemeral: reply.ephemeral,
  });
}

// ── Editor panel rendering and saved message updates ─────────────────────────
/** Build a private editor panel response. */
function panelReply(record: SavedEmbed) {
  return {
    flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2] as const,
    components: [panelContainer(record)],
  };
}

/** Build the updated editor panel response. */
function panelUpdate(record: SavedEmbed) {
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [panelContainer(record)],
  };
}

/** Build the controls and preview shown in the editor. */
function panelContainer(record: SavedEmbed) {
  const buttons = record.buttons.length
    ? record.buttons.map((button) => `• ${button.label}`).join("\n")
    : "None yet";

  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`**${record.embed.title || "New Embed"}**`),
      new TextDisplayBuilder().setContent(
        [
          record.embed.description || "No description yet.",
          "",
          `**Buttons**\n${buttons}`,
          "",
          record.channelId ? `Posted in <#${record.channelId}>` : "Not posted yet",
        ].join("\n"),
      ),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`eb:b:edit:${record.id}`)
          .setLabel("Edit")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`eb:b:btn:${record.id}`)
          .setLabel("Add Button")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`eb:b:post:${record.id}`)
          .setLabel(record.messageId ? "Post Again" : "Post")
          .setStyle(ButtonStyle.Primary),
      ),
    );

  if (record.buttons.length) {
    container.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`eb:b:rm:${record.id}`)
          .setPlaceholder("Remove a button")
          .addOptions(
            record.buttons.slice(0, 25).map((button) => ({
              label: button.label.slice(0, 100),
              value: button.id,
            })),
          ),
      ),
    );
  }

  return container;
}

/** Build the form for editing an embed body. */
function embedModal(record: SavedEmbed) {
  return modal(`eb:m:${record.id}:embed`, "Create Embed", [
    input("title", "Title", true, 256, false, record.embed.title),
    input("description", "Description", false, 4000, true, record.embed.description),
    input(
      "color",
      "Color hex (optional)",
      false,
      7,
      false,
      typeof record.embed.color === "number"
        ? record.embed.color.toString(16).padStart(6, "0")
        : undefined,
    ),
    input("image", "Image URL (optional)", false, 300, false, record.embed.imageUrl),
  ]);
}

/** Create a modal from its ID, title, and inputs. */
function modal(customId: string, title: string, inputs: TextInputBuilder[]) {
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addComponents(
      inputs.map((item) => new ActionRowBuilder<TextInputBuilder>().addComponents(item)),
    );
}

/** Create a text field with the requested validation settings. */
function input(
  id: string,
  label: string,
  required: boolean,
  max: number,
  paragraph = false,
  value?: string,
) {
  const builder = new TextInputBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setRequired(required)
    .setMaxLength(max)
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short);
  if (value) {
    builder.setValue(value.slice(0, max));
  }
  return builder;
}

// ── Published message synchronization and access checks ──────────────────────
/** Update the posted Discord message after a saved edit. */
async function syncPostedMessage(interaction: Interaction, record: SavedEmbed) {
  if (!record.channelId || !record.messageId || !interaction.guild) {
    return;
  }
  const channel = await interaction.guild.channels.fetch(record.channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    return;
  }
  const message = await channel.messages.fetch(record.messageId).catch(() => null);
  await message?.edit(buildPublishedPayload(record)).catch(() => undefined);
}

/** Reject users without embed edit permission. */
async function assertEditor(interaction: Interaction): Promise<boolean> {
  if (await isEditor(interaction)) {
    return true;
  }
  if (interaction.isRepliable()) {
    await interaction.reply(
      ephemeralContainerReply({
        title: "Executives Board only",
        body: "Only the Executives Board can create or edit embeds.",
      }),
    );
  }
  return false;
}

/** Check the configured editor roles and Discord permissions. */
async function isEditor(interaction: Interaction): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guild) {
    return false;
  }

  const member =
    interaction.member && "roles" in interaction.member
      ? interaction.member
      : await interaction.guild.members.fetch(interaction.user.id);

  if (memberRoleIds(member).some((id) => editorRoleIds.includes(id))) {
    return true;
  }

  const permissions = "permissions" in member ? member.permissions : undefined;
  return Boolean(
    permissions &&
    typeof permissions !== "string" &&
    permissions.has(PermissionFlagsBits.Administrator),
  );
}

/** Normalize role IDs from either cached or API interaction members. */
function memberRoleIds(member: GuildMember | Interaction["member"]): string[] {
  if (!member) {
    return [];
  }
  if (Array.isArray(member.roles)) {
    return member.roles;
  }
  return [...member.roles.cache.keys()];
}

/** Delete a published message when its saved embed is removed. */
async function removePostedMessage(interaction: Interaction, record: SavedEmbed) {
  if (!record.channelId || !record.messageId || !interaction.guild) {
    return;
  }
  const channel = await interaction.guild.channels.fetch(record.channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    return;
  }
  const message = await channel.messages.fetch(record.messageId).catch(() => null);
  await message?.delete().catch(() => undefined);
}

/** Treat empty form fields as missing values. */
function optional(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Check whether a supplied string begins with a web URL scheme. */
function looksLikeUrl(value: string): boolean {
  return /^(https?:\/\/|discord\.gg\/|www\.)/i.test(value);
}

/** Normalize and validate a URL before saving it. */
function normalizeUrl(value: string): string {
  if (/^https?:\/\//i.test(value)) {
    return value;
  }
  return `https://${value}`;
}
