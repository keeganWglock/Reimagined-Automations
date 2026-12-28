/**
 * Purpose: Checks the welcome channel, assigns the join role, and posts welcome messages.
 * Edit: Edit copy/layout here; channel and role IDs live in core/config.ts.
 * Stability: Medium: role assignment and member join event.
 * Data: No persistent data.
 * Debug: Check join intent, channel access, and role assignment logs.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  type Guild,
  type GuildMember,
} from "discord.js";
import { appendFooter, footerFile } from "../core/branding.js";
import { config } from "../core/config.js";
import { componentEmoji, type EmojiMap } from "../core/emojis.js";

const welcomeChannelId = "1585453936750501909";

/** Fill the welcome text with the joining member mention. */
function welcomeText(memberId: string): string {
  return `Welcome <@${memberId}> to **${config.brand.name}**! Check out our options and order today via services linked below!`;
}

/** Build the member welcome message and banner. */
export function buildWelcomePayload(memberId: string, memberCount: number, emojis: EmojiMap) {
  const count = new ButtonBuilder()
    .setCustomId("welcome:member-count")
    .setStyle(ButtonStyle.Secondary)
    .setEmoji(componentEmoji(emojis.globe) ?? "🌐")
    .setLabel(memberCount.toLocaleString("en-US"))
    .setDisabled(true);
  const services = new ButtonBuilder()
    .setStyle(ButtonStyle.Link)
    .setLabel("Services")
    .setURL(`https://discord.com/channels/${config.guildId}/${config.channels.services}`);
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(welcomeText(memberId)))
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    )
    .addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(count, services));
  appendFooter(container);
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files: [footerFile()],
    allowedMentions: { parse: [] as [], users: [memberId] },
  };
}

/** Reduce an unknown Discord error to a readable message. */
function errorDetail(error: unknown): string {
  const code = (error as { code?: number | string })?.code;
  return `${code ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}`;
}

/** Fetch the configured channel and check its type. */
async function fetchWelcomeChannel(guild: Guild) {
  const channel = await guild.channels.fetch(welcomeChannelId, { force: true });
  if (
    !channel ||
    channel.guildId !== guild.id ||
    (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)
  ) {
    throw new Error(
      `Welcome channel ${welcomeChannelId} is unavailable or is not a server text channel.`,
    );
  }
  return channel;
}

/** Check that the configured welcome channel is available. */
export async function checkWelcomeChannel(guild: Guild): Promise<void> {
  const channel = await fetchWelcomeChannel(guild);
  const bot = guild.members.me ?? (await guild.members.fetchMe());
  const permissions = channel.permissionsFor(bot);
  console.log(
    `Welcome channel ready: #${channel.name} (${channel.id}) | View Channel: ${permissions?.has(PermissionFlagsBits.ViewChannel)} | Send Messages: ${permissions?.has(PermissionFlagsBits.SendMessages)}`,
  );
}

/** Give a joining member the configured starter role. */
async function assignJoinRole(member: GuildMember): Promise<void> {
  try {
    if (
      !member.roles.cache.has(config.roles.unverified) &&
      !member.roles.cache.has(config.roles.communityMember)
    ) {
      await member.roles.add(config.roles.unverified, "Assign Unverified on join");
    }
  } catch (error) {
    console.error("Failed to assign Unverified on join:", errorDetail(error));
  }
}

/** Detect a Discord rejection of welcome components. */
function invalidComponents(error: unknown): boolean {
  return [50035, 10014].includes(Number((error as { code?: number | string })?.code));
}

/** Post the welcome payload, with fallback for rejected components. */
async function sendWelcome(member: GuildMember, emojis: EmojiMap): Promise<void> {
  console.log(`Welcome send attempt: ${member.id} -> ${welcomeChannelId}`);
  try {
    const channel = await fetchWelcomeChannel(member.guild);
    const payload = buildWelcomePayload(member.id, member.guild.memberCount, emojis);
    let message;
    try {
      // Let Discord authorize the send. A stale permission cache must not suppress the message.
      message = await channel.send(payload);
    } catch (error) {
      if (!invalidComponents(error)) throw error;
      console.warn("Welcome container rejected:", errorDetail(error));
      try {
        if (!emojis.globe) throw error;
        message = await channel.send(buildWelcomePayload(member.id, member.guild.memberCount, {}));
      } catch (fallbackError) {
        if (!invalidComponents(fallbackError)) throw fallbackError;
        // If Discord rejects the V2 layout, still welcome the member with the same text and buttons.
        console.warn(
          "Welcome V2 fallback: sending standard message with Services button:",
          errorDetail(fallbackError),
        );
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId("welcome:member-count")
            .setStyle(ButtonStyle.Secondary)
            .setEmoji("🌐")
            .setLabel(member.guild.memberCount.toLocaleString("en-US"))
            .setDisabled(true),
          new ButtonBuilder()
            .setStyle(ButtonStyle.Link)
            .setLabel("Services")
            .setURL(`https://discord.com/channels/${config.guildId}/${config.channels.services}`),
        );
        message = await channel.send({
          content: welcomeText(member.id),
          components: [row],
          allowedMentions: { parse: [], users: [member.id] },
        });
      }
    }
    console.log(`Welcome message sent: ${message.id} in ${channel.id} for ${member.id}`);
  } catch (error) {
    console.error(
      `Failed to send welcome message to ${welcomeChannelId} for ${member.id}:`,
      errorDetail(error),
    );
  }
}

/** Assign the join role and send the welcome message for a new member. */
export async function handleMemberJoin(member: GuildMember, emojis: EmojiMap): Promise<void> {
  if (member.guild.id !== config.guildId || member.user.bot) return;
  console.log(`Member joined: ${member.id} in ${member.guild.id}`);
  // Welcome delivery must not wait for the role API request to finish.
  await Promise.all([assignJoinRole(member), sendWelcome(member, emojis)]);
}
