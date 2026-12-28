/**
 * Purpose: Runs Discord to Roblox verification and resumes pending sessions.
 * Edit: Edit panel/UI here; Dock HTTP behavior lives in integrations/dock.ts.
 * Stability: High: role changes and external verification state.
 * Data: Pending Dock sessions in data/state.json.
 * Debug: Check Dock session status, link result, and role hierarchy.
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
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  type ButtonInteraction,
  type Client,
  type Guild,
  type GuildTextBasedChannel,
  type Message,
  type SendableChannels,
} from "discord.js";
import { appendFooter, footerFile } from "../core/branding.js";
import { config } from "../core/config.js";
import { debugEvent } from "../core/debug.js";
import {
  createVerificationSession,
  DockApiError,
  getDiscordVerification,
  getVerificationSession,
  type DockSession,
} from "../integrations/dock.js";
import { componentEmoji, type EmojiMap } from "../core/emojis.js";
import { loadState, projectPath, updateState, type PendingVerification } from "../core/state.js";
import { ephemeralContainerEdit, ephemeralContainerReply } from "../core/ui.js";

// Posted button IDs must match the checks in handleVerificationButton.
export const verificationIds = {
  start: "rd:verify:start",
  continue: "rd:verify:continue",
  change: "rd:verify:change",
} as const;

const activePolls = new Set<string>();
const robloxNames = new Map<string, string>();
const bannerName = "verification-banner.png";

/** Build the verification panel and its action buttons. */
export function buildVerificationPayload(emojis: EmojiMap) {
  const banner = new AttachmentBuilder(projectPath(config.assets.verificationBanner), {
    name: bannerName,
  });

  const button = new ButtonBuilder()
    .setCustomId(verificationIds.start)
    .setLabel("Verify")
    .setStyle(ButtonStyle.Secondary);
  const approved = componentEmoji(emojis.approved);
  if (approved) {
    button.setEmoji(approved);
  }

  const container = new ContainerBuilder()
    .clearAccentColor()
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(`attachment://${bannerName}`)
          .setDescription(`${config.brand.name} verification`),
      ),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `Verification in **${config.brand.name}** is essential to gain full access to the server and its features.`,
      ),
      new TextDisplayBuilder().setContent(
        [
          "**Getting Started:**",
          "- Click the **Verify** button below.",
          "- Follow the steps provided.",
        ].join("\n"),
      ),
      new TextDisplayBuilder().setContent(
        "> Completing verification helps keep our community safe and ensures a smooth experience for everyone.",
      ),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    )
    .addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(button));

  appendFooter(container);
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files: [banner, footerFile()],
  };
}

/** Edit the saved verification panel or post a replacement. */
export async function refreshVerificationPanel(
  channel: GuildTextBasedChannel,
  emojis: EmojiMap,
  messageId?: string,
): Promise<Message> {
  if (messageId) {
    try {
      const existing = await channel.messages.fetch(messageId);
      return existing.edit({...buildVerificationPayload(emojis), attachments: []});
    } catch {
      // The saved message is gone, so post a replacement.
    }
  }

  return publishVerificationPanel(channel, emojis);
}

/** Route verification buttons and start or continue a session. */
export async function handleVerificationButton(
  interaction: ButtonInteraction,
  emojis: EmojiMap,
): Promise<void> {
  debugEvent("verification", "button_received", {
    interactionId: interaction.id,
    userId: interaction.user.id,
    phase:
      interaction.customId === verificationIds.continue
        ? "continue"
        : interaction.customId === verificationIds.change
          ? "change"
          : "start",
  });
  if (!interaction.inGuild() || !interaction.guild) {
    await interaction.reply(
      ephemeralContainerReply({
        title: "Verification",
        body: "Verification only works inside the server.",
      }),
    );
    return;
  }

  if (interaction.customId === verificationIds.continue) {
    await handleContinue(interaction);
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await interaction.editReply(
    ephemeralContainerEdit({
      title: "Verification",
      body: "Checking your Dock verification status...",
    }),
  );

  const existing = await lookupLink(interaction.user.id);
  if (existing.linked && existing.robloxId && interaction.customId === verificationIds.start) {
    const username = await getRobloxUsername(existing.robloxId);
    await interaction.editReply(
      ephemeralContainerEdit({
        body: [
          `You already have the Roblox account **${username ?? existing.robloxId}** linked.`,
          "",
          "To switch to a different Roblox account, click **Change Account** below.",
          "To continue using your current account, click **Continue**.",
        ].join("\n"),
        buttons: [
          withEmoji(
            new ButtonBuilder()
              .setCustomId(verificationIds.change)
              .setLabel("Change Account")
              .setStyle(ButtonStyle.Secondary),
            emojis.contact,
          ),
          withEmoji(
            new ButtonBuilder()
              .setCustomId(verificationIds.continue)
              .setLabel("Continue")
              .setStyle(ButtonStyle.Success),
            emojis.approved,
          ),
        ],
      }),
    );
    return;
  }

  await startVerificationSession(interaction, emojis);
}

/** Continue a member verification after their confirmation click. */
async function handleContinue(interaction: ButtonInteraction): Promise<void> {
  if (!interaction.guild) {
    return;
  }

  await interaction.deferUpdate();
  await interaction.editReply(
    ephemeralContainerEdit({
      title: "Verification",
      body: "Confirming your linked account and updating your roles...",
    }),
  );
  const existing = await lookupLink(interaction.user.id);
  if (!existing.linked || !existing.robloxId) {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Verification",
        body: "No linked Roblox account was found. Click **Verify** to start again.",
      }),
    );
    return;
  }

  try {
    const result = await completeVerification(
      interaction.guild,
      interaction.user.id,
      existing.robloxId,
    );
    await interaction.editReply(ephemeralContainerEdit(result));
  } catch (error) {
    const code = Number((error as { code?: string | number })?.code);
    if (code !== 50013 && code !== 10011) throw error;
    console.error(
      `Verification role update failed (${code}) for ${interaction.user.id}. Check configured role IDs and bot hierarchy.`,
    );
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Verification",
        body: "Your Roblox account is linked, but I could not update your server roles. Ask management to check the configured roles, Manage Roles permission and bot role hierarchy.",
      }),
    );
  }
}

/** Create a Dock session and show the member its verification link. */
async function startVerificationSession(
  interaction: ButtonInteraction,
  emojis: EmojiMap,
): Promise<void> {
  if (!interaction.guild) {
    return;
  }

  const pid = process.env.DOCK_PID;
  if (!pid) {
    throw new DockApiError("Missing DOCK_PID.", 500, "MISSING_PID");
  }

  const session = await createVerificationSession({
    pid,
    clientId: interaction.user.id,
    guildId: config.guildId,
    idempotencyKey: `rd-verify-${interaction.user.id}-${Date.now()}`,
  });
  debugEvent("verification", "session_created", {
    userId: interaction.user.id,
    status: session.status,
  });

  await rememberSession(interaction.user.id, session);
  await interaction.editReply(
    ephemeralContainerEdit({
      title: "Verification",
      body: [
        "Open the Dock verification link and connect the Roblox account you want to use.",
        "This link expires in 5 minutes. Stay in Discord and verification will finish automatically.",
      ].join("\n"),
      buttons: [
        withEmoji(
          new ButtonBuilder()
            .setLabel("Open Verification")
            .setStyle(ButtonStyle.Link)
            .setURL(session.verifyUrl),
          emojis.contact,
        ),
      ],
    }),
  );

  const result = await waitForSession(session.id);
  debugEvent("verification", "session_finished", {
    userId: interaction.user.id,
    status: result.status,
  });
  await forgetSession(interaction.user.id);

  if (result.status !== "completed" || !result.result?.robloxId) {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Verification",
        body: "Verification did not finish. Click **Verify** to start a new check.",
      }),
    );
    return;
  }

  if (result.result.discordId && result.result.discordId !== interaction.user.id) {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Verification",
        body: "That verification belonged to a different Discord account.",
      }),
    );
    return;
  }

  const completed = await completeVerification(
    interaction.guild,
    interaction.user.id,
    result.result.robloxId,
  );
  await interaction.editReply(ephemeralContainerEdit(completed));
}

/** Apply successful verification to the Discord member. */
async function completeVerification(
  guild: Guild,
  discordId: string,
  robloxId: string,
): Promise<{ title: string; body: string }> {
  const username = (await getRobloxUsername(robloxId)) ?? robloxId;
  await grantVerifiedRole(guild, discordId);
  debugEvent("verification", "role_granted", { userId: discordId });
  const nicknameUpdated = await updateNickname(guild, discordId, username);

  return {
    title: "Verification Successful",
    body: [
      `Verified as **${username}**.`,
      nicknameUpdated
        ? `Nickname updated to **${username}**.`
        : "Your Community Member role has been applied.",
    ].join("\n"),
  };
}

/** Resume polling verification sessions saved before a restart. */
export async function resumePendingVerifications(client: Client): Promise<void> {
  const state = await loadState();
  const pending = state.pendingVerifications ?? {};
  const guild = await client.guilds.fetch(config.guildId);

  for (const [discordId, session] of Object.entries(pending)) {
    if (Date.parse(session.expiresAt) <= Date.now()) {
      await forgetSession(discordId);
      continue;
    }

    void finishPendingSession(guild, discordId, session.sessionId);
  }
}

/** Finish or clear a session restored from disk. */
async function finishPendingSession(
  guild: Guild,
  discordId: string,
  sessionId: string,
): Promise<void> {
  try {
    const result = await waitForSession(sessionId);
    await forgetSession(discordId);
    if (result.status === "completed" && result.result?.robloxId) {
      if (!result.result.discordId || result.result.discordId === discordId) {
        await completeVerification(guild, discordId, result.result.robloxId);
      }
    }
  } catch (error) {
    console.error("Failed to resume verification session:", error);
  }
}

/** Fetch one Dock session status with long polling. */
async function waitForSession(sessionId: string): Promise<DockSession> {
  if (activePolls.has(sessionId)) {
    return pollUntilTerminal(sessionId);
  }

  activePolls.add(sessionId);
  try {
    return await pollUntilTerminal(sessionId);
  } finally {
    activePolls.delete(sessionId);
  }
}

/** Keep polling until Dock reports success, failure, or expiry. */
async function pollUntilTerminal(sessionId: string): Promise<DockSession> {
  const deadline = Date.now() + 5 * 60 * 1000;

  while (Date.now() < deadline) {
    const session = await getVerificationSession(sessionId, 25);
    if (session.status !== "pending") {
      return session;
    }
  }

  return {
    id: sessionId,
    pid: process.env.DOCK_PID ?? "",
    clientId: "",
    guildId: config.guildId,
    status: "expired",
    statusReason: "timeout",
    expiresAt: new Date().toISOString(),
    verifyUrl: "",
    result: null,
  };
}

/** Check whether a Discord account already has a Roblox link. */
async function lookupLink(discordId: string) {
  try {
    return await getDiscordVerification(discordId, config.guildId);
  } catch (error) {
    if (
      error instanceof DockApiError &&
      (error.status === 404 || error.code === "LINK_NOT_FOUND")
    ) {
      return { linked: false, discordId, robloxId: null, lastVerifiedAt: null };
    }
    throw error;
  }
}

/** Replace the unverified role with the member role. */
async function grantVerifiedRole(guild: Guild, discordId: string): Promise<void> {
  const member = await guild.members.fetch(discordId);
  if (!member.roles.cache.has(config.roles.communityMember)) {
    await member.roles.add(config.roles.communityMember, "Dock Roblox verification completed");
  }
  if (member.roles.cache.has(config.roles.unverified)) {
    await member.roles.remove(config.roles.unverified, "Dock Roblox verification completed");
  }
}

/** Set the Discord nickname to the verified Roblox username. */
async function updateNickname(guild: Guild, discordId: string, username: string): Promise<boolean> {
  try {
    const member = await guild.members.fetch(discordId);
    if (!member.manageable) {
      return false;
    }
    await member.setNickname(username.slice(0, 32), "Dock verification completed");
    return true;
  } catch {
    return false;
  }
}

/** Resolve a Roblox user ID to its current username. */
async function getRobloxUsername(robloxId: string): Promise<string | null> {
  const cached = robloxNames.get(robloxId);
  if (cached) {
    return cached;
  }

  try {
    const response = await fetch(`https://users.roblox.com/v1/users/${robloxId}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as { name?: string };
    if (!data.name) {
      return null;
    }
    robloxNames.set(robloxId, data.name);
    return data.name;
  } catch {
    return null;
  }
}

/** Persist a session so restart can resume it. */
async function rememberSession(discordId: string, session: DockSession): Promise<void> {
  await updateState((state) => ({
    ...state,
    pendingVerifications: {
      ...(state.pendingVerifications ?? {}),
      [discordId]: {
        sessionId: session.id,
        expiresAt: session.expiresAt,
      } satisfies PendingVerification,
    },
  }));
}

/** Remove a finished session from persistent state. */
async function forgetSession(discordId: string): Promise<void> {
  await updateState((state) => {
    if (!state.pendingVerifications?.[discordId]) {
      return state;
    }

    const pendingVerifications = { ...state.pendingVerifications };
    delete pendingVerifications[discordId];
    return { ...state, pendingVerifications };
  });
}

/** Post the verification panel when no saved message exists. */
async function publishVerificationPanel(
  channel: SendableChannels,
  emojis: EmojiMap,
): Promise<Message> {
  return channel.send(buildVerificationPayload(emojis));
}

/** Attach a custom emoji to a button when available. */
function withEmoji(button: ButtonBuilder, emoji?: EmojiMap[keyof EmojiMap]) {
  const resolved = componentEmoji(emoji);
  return resolved ? button.setEmoji(resolved) : button;
}
