/**
 * Purpose: Manages support tickets, permissions, transcripts, and ticket persistence.
 * Edit: Edit workflow here and support panel content in embeds/support.ts.
 * Stability: High: channel permissions, ticket data, and transcripts.
 * Data: data/supportTickets.json and Cookie API transcript URLs.
 * Debug: Enable DEBUG_SCOPES=support; follow ticketId through transcript, log, DM, and deletion.
 */
import { randomInt } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import {
  ActionRowBuilder,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle,
  OverwriteType,
  type Guild,
  type ButtonInteraction,
  type ModalSubmitInteraction,
  type Message,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import { config } from "../core/config.js";
import {
  managementTicketOverwrites,
  syncTicketManagementAccess,
  ticketManagementRoles,
} from "../core/ticketPermissions.js";
import { projectPath } from "../core/state.js";
import { debugEvent, errorCode } from "../core/debug.js";
import { ephemeralContainerEdit, ephemeralContainerReply } from "../core/ui.js";

import {
  supportConfig,
  supportIds as ids,
  openingPayload,
  closedPayload,
  closeRequestPayload,
  supportNotice,
} from "../embeds/support.js";
export { supportConfig };

const statePath = projectPath("data", "supportTickets.json");

// ── Saved ticket state ────────────────────────────────────────────────────────
type Ticket = {
  id: string;
  owner: string;
  channelId?: string;
  status: "creating" | "open" | "closed";
  createdAt: number;
  inquiry?: string;
  claimedBy?: string;
  claimPermissions?: {
    roleAllow: string;
    roleDeny: string;
    memberAllow?: string;
    memberDeny?: string;
  };
  closeRequested?: boolean;
  transcript?: string;
  closer?: string;
  reason?: string;
  closedAt?: number;
  logSent?: boolean;
  dmSent?: boolean;
  dmFailed?: boolean;
};
// Closure is resumable: save the transcript URL first, then the private log,
// then the owner DM, then delete the channel. The three sent flags prevent
// duplicate messages when a later step fails and staff retries Close.
type Tickets = Record<string, Ticket>;
let queue: Promise<unknown> = Promise.resolve();

/** Run ticket changes one at a time so IDs and writes do not race. */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

/** Load support tickets from their persistent JSON file. */
async function load(): Promise<Tickets> {
  try {
    return JSON.parse(await readFile(statePath, "utf8")) as Tickets;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/** Atomically replace the support ticket JSON file. */
async function save(tickets: Tickets): Promise<void> {
  await mkdir(projectPath("data"), { recursive: true });
  const temp = `${statePath}.tmp`;
  await writeFile(temp, JSON.stringify(tickets, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(temp, statePath);
}

/** Check Customer Relations membership for ticket actions. */
function staff(
  member: { roles: { cache: { has(id: string): boolean } } } | null,
): boolean {
  return !!member?.roles.cache.has(supportConfig.staffRole);
}

/** Upgrade recorded open support channels on startup, not just newly created tickets. */
export async function syncSupportManagementAccess(guild: Guild): Promise<void> {
  if (guild.id !== config.guildId) return;
  await serial(async () => {
    const tickets = await load();
    for (const ticket of Object.values(tickets)) {
      if (
        ticket.status !== "open" ||
        !ticket.channelId ||
        ticket.transcript ||
        ticket.closedAt
      )
        continue;
      try {
        const channel = await guild.channels.fetch(ticket.channelId);
        if (
          channel?.type === ChannelType.GuildText &&
          channel.parentId === supportConfig.category
        )
          await syncTicketManagementAccess(channel);
      } catch (error) {
        console.warn(
          `Support management permissions ${ticket.id}:`,
          errorCode(error),
        );
      }
    }
  });
}

/** Find the open ticket for a Discord channel. */
function ticketFor(tickets: Tickets, channelId: string): Ticket | undefined {
  return Object.values(tickets).find(
    (ticket) => ticket.channelId === channelId && ticket.status === "open",
  );
}

/** Reserve an unused ticket number. */
function newId(tickets: Tickets): string {
  if (Object.keys(tickets).length >= 10000000)
    throw new Error("Support ID space exhausted.");
  let id: string;
  do {
    id = `support-${String(randomInt(10000000)).padStart(7, "0")}`;
  } while (tickets[id]);
  return id;
}

// ── Ticket creation ───────────────────────────────────────────────────────────
/** Show the support inquiry form when a member opens a ticket. */
export async function openSupport(
  interaction: ButtonInteraction,
): Promise<void> {
  const modal = new ModalBuilder()
    .setCustomId(ids.inquiry)
    .setTitle("Contact Support")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("inquiry")
          .setLabel("State your inquiry")
          .setStyle(TextInputStyle.Paragraph)
          .setMinLength(1)
          .setMaxLength(1000)
          .setRequired(true),
      ),
    );
  await interaction.showModal(modal);
}

/** Create a private ticket channel from the inquiry form. */
async function createSupport(
  interaction: ModalSubmitInteraction,
): Promise<void> {
  const inquiry = interaction.fields.getTextInputValue("inquiry").trim();
  if (!inquiry) {
    await interaction.reply(
      ephemeralContainerReply({ body: "Please provide your inquiry." }),
    );
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await serial(async () => {
    const guild = interaction.guild;
    if (!guild || guild.id !== config.guildId)
      throw new Error("Wrong support server.");
    const tickets = await load();
    const old = Object.values(tickets).find(
      (ticket) =>
        ticket.owner === interaction.user.id && ticket.status !== "closed",
    );
    if (old) {
      const channel = old.channelId
        ? await guild.channels.fetch(old.channelId).catch((error) => {
            if (Number((error as { code?: number }).code) === 10003)
              return null;
            throw error;
          })
        : (await guild.channels.fetch()).find(
            (c) => c?.type === ChannelType.GuildText && c.topic === old.id,
          );
      if (channel) {
        old.channelId = channel.id;
        old.status = "open";
        await save(tickets);
        await interaction.editReply(
          ephemeralContainerEdit({
            title: "Support Ticket",
            body: `You already have a ticket: <#${channel.id}>.`,
          }),
        );
        return;
      }
      // Never reuse a reserved ID, including after an interrupted creation.
      old.status = "closed";
      await save(tickets);
    }
    const category = await guild.channels.fetch(supportConfig.category);
    const role = await guild.roles.fetch(supportConfig.staffRole);
    if (!category || category.type !== ChannelType.GuildCategory || !role)
      throw new Error(
        "Support category or Customer Relations role is unavailable.",
      );
    const ticket: Ticket = {
      id: newId(tickets),
      owner: interaction.user.id,
      status: "creating",
      createdAt: Date.now(),
      inquiry,
    };
    tickets[ticket.id] = ticket;
    await save(tickets);
    const access = [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.AttachFiles,
    ];
    const channel = await guild.channels.create({
      name: ticket.id,
      type: ChannelType.GuildText,
      parent: category.id,
      topic: ticket.id,
      permissionOverwrites: [
        { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: role.id, allow: access },
        ...managementTicketOverwrites(),
        { id: ticket.owner, allow: access },
        {
          id: interaction.client.user.id,
          allow: [
            ...access,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.ManageRoles,
            PermissionFlagsBits.ManageMessages,
            PermissionFlagsBits.EmbedLinks,
          ],
        },
      ],
      reason: `Support ticket ${ticket.id}`,
    });
    ticket.channelId = channel.id;
    ticket.status = "open";
    await save(tickets);
    debugEvent("support", "ticket_opened", {
      ticketId: ticket.id,
      channelId: channel.id,
      userId: ticket.owner,
    });
    try {
      await channel.send(openingPayload(ticket));
    } catch (error) {
      console.error(
        `Support opening message ${ticket.id}:`,
        error instanceof Error ? error.message : "failed",
      );
      await interaction.editReply(
        ephemeralContainerEdit({
          title: "Support Ticket Created",
          body: `Your ticket is ready: <#${channel.id}>. The opening message failed; please post your inquiry there.`,
        }),
      );
      return;
    }
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Support Ticket Created",
        body: `Your ticket is ready: <#${channel.id}>.`,
      }),
    );
  });
}

/** Remove a ticket control message after it is handled. */
async function deleteCommand(message: Message): Promise<void> {
  try {
    await message.delete();
  } catch (error) {
    console.warn(
      `Support command deletion ${message.id}:`,
      error instanceof Error ? error.message : "failed",
    );
  }
}

// ── Staff text commands ───────────────────────────────────────────────────────
/** Apply staff ticket commands for access, naming, and customer relations. */
export async function handleSupportPrefix(message: Message): Promise<boolean> {
  const match = /^-(add|remove|rename|cr)(?:\s+([\s\S]*))?$/i.exec(
    message.content.trim(),
  );
  if (
    !match ||
    !message.guild ||
    message.guild.id !== config.guildId ||
    message.channel.type !== ChannelType.GuildText
  )
    return false;
  return serial(async () => {
    const tickets = await load();
    const ticket = ticketFor(tickets, message.channelId);
    if (!ticket) return false;
    const channel = message.channel as TextChannel;
    if (!staff(message.member)) {
      await channel.send("Only Customer Relations can use this command.");
      return true;
    }
    if (ticket.transcript) {
      await channel.send(
        "This ticket is being closed. Retry closing it before making changes.",
      );
      return true;
    }
    const command = match[1]?.toLowerCase();
    const input = (match[2] ?? "").trim();
    if (!command) return false;
    if (command === "rename") {
      const name = input
        .toLowerCase()
        .replace(/\s+/g, "-")
        .replace(/[^a-z0-9_-]/g, "")
        .slice(0, 100);
      if (!name) {
        await channel.send("Usage: `-rename new-name`");
        return true;
      }
      await channel.setName(name);
      await deleteCommand(message);
      await channel.send(
        supportNotice(`Channel Renamed to **${channel.name}**.`),
      );
      return true;
    }
    if (command === "cr") {
      ticket.closeRequested = true;
      await save(tickets);
      debugEvent("support", "close_requested", {
        ticketId: ticket.id,
        channelId: channel.id,
      });
      await deleteCommand(message);
      await channel.send(closeRequestPayload(ticket.owner));
      return true;
    }
    const target = /^(?:<@!?(\d+)>|<@&(\d+)>|(\d+))$/.exec(input);
    if (!target) {
      await channel.send(`Usage: \`-${command} @user\` or \`-${command} ID\`.`);
      return true;
    }
    const id = target[1] || target[2] || target[3];
    if (!id) return false;
    if (
      id === ticket.owner ||
      id === supportConfig.staffRole ||
      ticketManagementRoles.includes(id) ||
      id === message.guild!.id ||
      id === message.client.user.id
    ) {
      await channel.send(
        "The ticket owner, support and management roles, server default role and bot cannot be changed.",
      );
      return true;
    }
    const role =
      !target[1] && command === "remove"
        ? await message.guild!.roles.fetch(id).catch(() => null)
        : null;
    if (role) {
      if (role.permissions.has(PermissionFlagsBits.Administrator)) {
        await channel.send(
          "Administrator access cannot be removed through a channel overwrite.",
        );
        return true;
      }
      await channel.permissionOverwrites.edit(
        role,
        { ViewChannel: false },
        { type: OverwriteType.Role },
      );
    } else {
      const member = await message.guild!.members.fetch(id).catch(() => null);
      if (!member) {
        await channel.send("That member is not in the server.");
        return true;
      }
      if (
        staff(member) ||
        ticketManagementRoles.some((id) => member.roles.cache.has(id)) ||
        member.permissions.has(PermissionFlagsBits.Administrator)
      ) {
        await channel.send(
          "Customer Relations, managers, supervisors and administrators cannot be changed with this command.",
        );
        return true;
      }
      await channel.permissionOverwrites.edit(
        member,
        command === "add"
          ? {
              ViewChannel: true,
              SendMessages: true,
              ReadMessageHistory: true,
              AttachFiles: true,
            }
          : {
              ViewChannel: false,
              SendMessages: false,
              ReadMessageHistory: false,
            },
      );
    }
    await deleteCommand(message);
    await channel.send(
      supportNotice(
        `${command === "add" ? "Added" : "Removed"} **${role ? `<@&${id}>` : `<@${id}>`}** ${command === "add" ? "to" : "from"} the ticket.${role ? " Members with separate access permissions retain their access." : ""}`,
      ),
    );
    return true;
  });
}

/** Check whether a component ID belongs to the support workflow. */
export function isSupportInteraction(interaction: {
  customId: string;
}): boolean {
  return Object.values(ids).some((id) => id === interaction.customId);
}

// ── Transcript export ─────────────────────────────────────────────────────────
/** Reject transcript requests beyond the external service limit. */
export async function checkTranscriptLimit(
  channel: TextChannel | ThreadChannel,
): Promise<void> {
  let before: string | undefined;
  for (let count = 0; count < 500;) {
    const page = await channel.messages.fetch({
      limit: 100,
      ...(before ? { before } : {}),
      cache: false,
    });
    if (page.size < 100) return;
    count += page.size;
    before = page.last()?.id;
    if (!before) return;
  }
  if ((await channel.messages.fetch({ limit: 1, before, cache: false })).size) {
    throw new Error(
      "Cookie API supports at most 500 messages. Export the complete conversation manually before closing.",
    );
  }
}

/**
 * Request and validate an external transcript before ticket deletion.
 * Cookie API receives a direct bot token only when the VPS operator enables
 * COOKIE_API_USE_DIRECT_TOKEN. Never log headers, body, or response text.
 * Failure leaves the ticket channel intact so staff can retry.
 */
export async function createTranscript(
  ticket: Pick<Ticket, "id" | "channelId">,
  botId: string,
  channelId: string,
): Promise<string> {
  const key = process.env.COOKIE_API_KEY?.trim();
  if (!key)
    throw new Error(
      "COOKIE_API_KEY is not configured; the ticket has not been deleted.",
    );
  if (!/^\d{17,20}$/.test(channelId) || ticket.channelId !== channelId)
    throw new Error("Invalid support transcript channel ID.");
  if (!/^\d{17,20}$/.test(botId))
    throw new Error("Invalid support transcript bot ID.");
  const endpoint = new URL("https://api.cookie-api.com/api/transcript");
  endpoint.searchParams.set("channel_id", channelId);
  type TranscriptResponse = {
    success?: boolean;
    url?: string;
    errors?: { id?: string; code?: number; message?: string }[];
  } | null;
  // Registered-bot authentication is the default. Direct token authentication is
  // documented by Cookie API, but must be explicitly enabled by the operator.
  const direct =
    process.env.COOKIE_API_USE_DIRECT_TOKEN?.trim().toLowerCase() === "true";
  const botToken = direct
    ? process.env.DISCORD_TOKEN?.trim() || process.env.BOT_TOKEN?.trim()
    : `{BOT:${botId}}`;
  if (!botToken)
    throw new Error(
      "Cookie API direct token mode requires DISCORD_TOKEN or BOT_TOKEN.",
    );
  // Use the documented V1 query parameter and JSON body. Cookie API accepts
  // Node's fetch client for direct-token requests from this VPS.
  const body = JSON.stringify({ bot_token: botToken });
  console.info(
    `RD transcript v4: POST ${endpoint.pathname}${endpoint.search} (JSON, ${direct ? "direct token" : "registered bot"}) for ${ticket.id}`,
  );
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: key,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body,
    });
  } catch {
    throw new Error(
      "Cookie API HTTPS request failed or timed out. The ticket has been retained.",
    );
  }
  const status = response.status;
  debugEvent("support", "transcript_response", {
    ticketId: ticket.id,
    channelId,
    httpStatus: status,
  });
  let result: TranscriptResponse = null;
  try {
    const raw = await response.text();
    if (raw.length > 1024 * 1024)
      throw new Error("Cookie API response exceeded the size limit.");
    result = JSON.parse(raw) as TranscriptResponse;
  } catch {
    /* Report HTTP status without leaking the response body. */
  }
  const ok = status >= 200 && status < 300;
  if (
    !ok ||
    !result?.success ||
    typeof result.url !== "string" ||
    !result.url
  ) {
    const codes = Array.isArray(result?.errors)
      ? result.errors
          .map((error) => error?.code)
          .filter((code) => Number.isSafeInteger(code))
          .join(", ")
      : "";
    // Report only allowlisted parameter names and validated correlation IDs, never secrets.
    for (const error of Array.isArray(result?.errors) ? result.errors : []) {
      const correlation =
        typeof error?.id === "string" &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(error.id)
          ? error.id
          : "unavailable";
      const fields =
        typeof error?.message === "string"
          ? [
              ...new Set(
                error.message.match(
                  /\b(?:channel_id|bot_token|bot_id|title|description|name_in_url|password)\b/gi,
                ) ?? [],
              ),
            ].join(", ")
          : "";
      console.warn(
        `RD transcript v4: API code ${Number.isSafeInteger(error?.code) ? error.code : "unknown"}; reported fields: ${fields || "none"}; request ID: ${correlation}`,
      );
    }
    throw new Error(
      `Cookie API returned HTTP ${status}${codes ? ` (API code ${codes})` : ""}${ok ? ": no successful transcript URL" : ""}.`,
    );
  }
  const url = new URL(result.url);
  if (
    url.protocol !== "https:" ||
    !["www.cookie-api.com", "cookie-api.com"].includes(url.hostname) ||
    !url.pathname.startsWith("/transcripts/")
  )
    throw new Error("Cookie API returned an unexpected transcript URL.");
  return url.href;
}

// ── Button routing, claiming, and closure ─────────────────────────────────────
/** Route support form submissions and ticket buttons. */
export async function handleSupportInteraction(
  interaction: ButtonInteraction | ModalSubmitInteraction,
): Promise<void> {
  if (interaction.isModalSubmit() && interaction.customId === ids.inquiry) {
    await createSupport(interaction);
    return;
  }
  const guild = interaction.guild;
  if (!guild || guild.id !== config.guildId || !interaction.channelId) return;
  const channelId = interaction.channelId;
  const initial = ticketFor(await load(), channelId);
  const member = interaction.member;
  const isStaff =
    !!member &&
    (Array.isArray(member.roles)
      ? member.roles.includes(supportConfig.staffRole)
      : member.roles.cache.has(supportConfig.staffRole));
  if (
    interaction.isButton() &&
    (interaction.customId === ids.claim || interaction.customId === ids.unclaim)
  ) {
    await handleClaimInteraction(
      interaction,
      guild,
      channelId,
      initial,
      isStaff,
    );
    return;
  }

  await handleCloseInteraction(interaction, guild, channelId, initial, isStaff);
}

// Keep claim permission changes separate from the ticket closing workflow.
async function handleClaimInteraction(
  interaction: ButtonInteraction,
  guild: Guild,
  channelId: string,
  initial: Ticket | undefined,
  isStaff: boolean,
): Promise<void> {
  if (!initial || !isStaff) {
    await interaction.reply(
      ephemeralContainerReply({
        body: "Only Customer Relations can claim this ticket.",
      }),
    );
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await serial(async () => {
    const tickets = await load();
    const ticket = ticketFor(tickets, channelId);
    if (!ticket || ticket.transcript) {
      await interaction.editReply("This ticket is closing or closed.");
      return;
    }
    const unclaim = interaction.customId === ids.unclaim;
    if (unclaim && ticket.claimedBy !== interaction.user.id) {
      await interaction.editReply(
        "Only the assigned Customer Relations member can unclaim this ticket.",
      );
      return;
    }
    if (!unclaim && ticket.claimedBy) {
      await interaction.editReply(
        `This ticket is already claimed by <@${ticket.claimedBy}>.`,
      );
      return;
    }
    const channel = await guild.channels.fetch(channelId);
    if (!channel || channel.type !== ChannelType.GuildText)
      throw new Error("Ticket channel is unavailable.");
    const role = channel.permissionOverwrites.cache.get(
      supportConfig.staffRole,
    );
    if (!role)
      throw new Error("Customer Relations ticket permissions are missing.");
    const current = channel.permissionOverwrites.cache.get(interaction.user.id);
    const before = channel.permissionOverwrites.cache.map((overwrite) => ({
      id: overwrite.id,
      type: overwrite.type,
      allow: overwrite.allow.bitfield,
      deny: overwrite.deny.bitfield,
    }));
    const next = before.map((overwrite) => ({ ...overwrite }));
    for (const entry of managementTicketOverwrites()) {
      const id = String(entry.id);
      const bits = entry.allow as bigint;
      const existing = next.find((overwrite) => overwrite.id === id);
      if (existing) {
        existing.allow |= bits;
        existing.deny &= ~bits;
      } else {
        next.push({ id, type: OverwriteType.Role, allow: bits, deny: 0n });
      }
    }
    const roleEntry = next.find(
      (overwrite) => overwrite.id === supportConfig.staffRole,
    );
    if (!roleEntry)
      throw new Error("Customer Relations permission entry is missing.");
    const memberEntry = next.find(
      (overwrite) => overwrite.id === interaction.user.id,
    );
    const speaking =
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.SendMessagesInThreads |
      PermissionFlagsBits.CreatePublicThreads |
      PermissionFlagsBits.CreatePrivateThreads;
    const oldClaim = ticket.claimedBy;
    const oldPermissions = ticket.claimPermissions;
    if (unclaim) {
      const saved = ticket.claimPermissions;
      if (saved) {
        // Restore only bits changed by claiming, retaining unrelated permission edits.
        roleEntry.allow =
          (roleEntry.allow & ~speaking) | (BigInt(saved.roleAllow) & speaking);
        roleEntry.deny =
          (roleEntry.deny & ~speaking) | (BigInt(saved.roleDeny) & speaking);
        if (memberEntry) {
          memberEntry.allow =
            (memberEntry.allow & ~speaking) |
            (BigInt(saved.memberAllow ?? "0") & speaking);
          memberEntry.deny =
            (memberEntry.deny & ~speaking) |
            (BigInt(saved.memberDeny ?? "0") & speaking);
          if (
            saved.memberAllow === undefined &&
            memberEntry.allow === 0n &&
            memberEntry.deny === 0n
          )
            next.splice(next.indexOf(memberEntry), 1);
        }
      }
      delete ticket.claimedBy;
      delete ticket.claimPermissions;
    } else {
      ticket.claimPermissions = {
        roleAllow: String(role.allow.bitfield),
        roleDeny: String(role.deny.bitfield),
        ...(current
          ? {
              memberAllow: String(current.allow.bitfield),
              memberDeny: String(current.deny.bitfield),
            }
          : {}),
      };
      roleEntry.allow &= ~speaking;
      roleEntry.deny |= speaking;
      if (memberEntry) {
        memberEntry.allow |= speaking;
        memberEntry.deny &= ~speaking;
      } else
        next.push({
          id: interaction.user.id,
          type: OverwriteType.Member,
          allow: speaking,
          deny: 0n,
        });
      ticket.claimedBy = interaction.user.id;
    }
    try {
      await channel.permissionOverwrites.set(
        next,
        unclaim ? "Support ticket unclaimed" : "Support ticket claimed",
      );
      await save(tickets);
    } catch (error) {
      ticket.claimedBy = oldClaim;
      ticket.claimPermissions = oldPermissions;
      await channel.permissionOverwrites
        .set(
          before,
          "Restore support ticket permissions after failed claim change",
        )
        .catch((restore) =>
          console.error("Support permission restore failed:", restore),
        );
      throw error;
    }
    const payload = openingPayload(ticket);
    try {
      await interaction.message.edit({
        ...payload,
        attachments: [],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.warn(
        `Support claim message ${ticket.id}:`,
        error instanceof Error ? error.message : "failed",
      );
      await channel.send({ ...payload, allowedMentions: { parse: [] } });
    }
    await channel.send(
      supportNotice(
        unclaim
          ? `Ticket unclaimed by **<@${interaction.user.id}>**. Customer Relations can now respond.`
          : `Ticket claimed by **<@${interaction.user.id}>**.`,
      ),
    );
    await interaction.editReply(
      unclaim ? "Ticket unclaimed." : "Ticket claimed.",
    );
  });
}

// Closing is resumable after a transcript, log, or DM failure.
async function handleCloseInteraction(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  guild: Guild,
  channelId: string,
  initial: Ticket | undefined,
  isStaff: boolean,
): Promise<void> {
  const ownerConfirmation =
    interaction.customId === ids.confirm &&
    initial?.owner === interaction.user.id &&
    initial.closeRequested;
  if (!initial || (!isStaff && !ownerConfirmation)) {
    await interaction.reply(
      ephemeralContainerReply({ body: "You cannot close this ticket." }),
    );
    return;
  }
  if (interaction.isButton() && !ownerConfirmation && !initial.transcript) {
    const modal = new ModalBuilder()
      .setCustomId(ids.reason)
      .setTitle("Close Support Ticket")
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("reason")
            .setLabel("Reason for closure")
            .setStyle(TextInputStyle.Paragraph)
            .setMaxLength(500)
            .setRequired(true),
        ),
      );
    await interaction.showModal(modal);
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await serial(async () => {
    const tickets = await load();
    const ticket = ticketFor(tickets, channelId);
    if (!ticket) {
      await interaction.editReply("This ticket is already closed.");
      return;
    }

    const started = Date.now();
    let phase = "fetch_channel";
    let channelDeleted = false;
    debugEvent("support", "close_started", {
      ticketId: ticket.id,
      channelId,
      userId: interaction.user.id,
      phase: ticket.transcript ? "resume" : "new_close",
    });

    try {
      const channel = await guild.channels.fetch(channelId);
      if (!channel || channel.type !== ChannelType.GuildText) {
        throw new Error("Ticket channel is unavailable.");
      }

      phase = "check_log";
      const log = await guild.channels.fetch(supportConfig.logChannel);
      if (
        !log ||
        log.type !== ChannelType.GuildText ||
        log
          .permissionsFor(guild.roles.everyone)
          ?.has(PermissionFlagsBits.ViewChannel)
      ) {
        await interaction.editReply(
          "The support log channel must exist and be private before closing tickets.",
        );
        debugEvent("support", "close_blocked", {
          ticketId: ticket.id,
          channelId,
          phase,
        });
        return;
      }

      if (!ticket.transcript) {
        ticket.closer = interaction.user.id;
        ticket.reason = interaction.isModalSubmit()
          ? interaction.fields.getTextInputValue("reason").trim()
          : "Confirmed resolved by ticket opener";
        ticket.closedAt = Date.now();
        await save(tickets);

        phase = "transcript_limit";
        await checkTranscriptLimit(channel);
        phase = "transcript_request";
        ticket.transcript = await createTranscript(
          ticket,
          interaction.client.user.id,
          channel.id,
        );
        await save(tickets);
        console.info(`Support transcript created for ${ticket.id}.`);
        debugEvent("support", "transcript_saved", {
          ticketId: ticket.id,
          channelId,
        });
      }

      phase = "log_send";
      if (!ticket.logSent) {
        await log.send(closedPayload(ticket, true));
        ticket.logSent = true;
        await save(tickets);
        debugEvent("support", "closure_logged", {
          ticketId: ticket.id,
          channelId: log.id,
        });
      }

      phase = "owner_dm";
      if (!ticket.dmSent && !ticket.dmFailed) {
        try {
          const user = await interaction.client.users.fetch(ticket.owner);
          await user.send(closedPayload(ticket, false));
          ticket.dmSent = true;
          debugEvent("support", "closure_dm_sent", {
            ticketId: ticket.id,
            userId: ticket.owner,
          });
        } catch {
          ticket.dmFailed = true;
          await log.send({
            content: `DM delivery failed for ${ticket.id}. Customer Relations can provide the transcript privately.`,
            allowedMentions: { parse: [] },
          });
          debugEvent("support", "closure_dm_failed", {
            ticketId: ticket.id,
            userId: ticket.owner,
          });
        }
        await save(tickets);
      }

      await interaction.editReply(`Ticket closed. Support ID: ${ticket.id}.`);
      phase = "channel_delete";
      await channel.delete(`Support ticket ${ticket.id} closed`);
      channelDeleted = true;
      phase = "save_closed";
      ticket.status = "closed";
      await save(tickets);
      debugEvent("support", "ticket_closed", {
        ticketId: ticket.id,
        channelId,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown error";
      const cookieError =
        detail.startsWith("Cookie API supports") ||
        detail.startsWith("Cookie API returned HTTP");
      const status = /^Cookie API returned HTTP (\d{3})/.exec(detail)?.[1];
      console.error(
        `Support close ${ticket.id} failed at ${phase} (error ${errorCode(error)}${status ? `, HTTP ${status}` : ""}).`,
      );
      debugEvent("support", "close_failed", {
        ticketId: ticket.id,
        channelId,
        phase,
        errorCode: errorCode(error),
        httpStatus: status ? Number(status) : undefined,
        durationMs: Date.now() - started,
      });
      const guidance = channelDeleted
        ? "The channel was deleted, but the closure record could not be saved. Contact management."
        : cookieError
          ? `The ticket has been retained. ${detail} Please check Cookie API and retry Close.`
          : "The ticket has been retained. Please check Cookie API and log permissions, then retry Close.";
      await interaction
        .editReply(`Unable to finish closing this ticket. ${guidance}`)
        .catch(() => undefined);
    }
  });
}
