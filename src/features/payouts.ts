/** Executive payout accounting and designer balance views. Never sends Robux itself. */
import { randomBytes } from "node:crypto";
import {
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContainerBuilder,
  FileBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextDisplayBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
} from "discord.js";
import { appendFooter, footerFile } from "../core/branding.js";
import { config } from "../core/config.js";
import { serviceConfig } from "../core/serviceConfig.js";
import { buildNoticeContainer } from "../core/ui.js";
import { emojiMention, type EmojiMap } from "../core/emojis.js";
import {
  dockLinkedRobloxId,
  robloxUsername,
  getGroupFunds,
} from "../commerce/roblox.js";
import {
  adjustPayout,
  balances,
  balanceFor,
  payoutRevision,
  settlePayouts,
  preparePayoutBatch,
  cancelPayoutBatch,
  withPayoutLedger,
  type PayoutAccount,
  type PayoutAudit,
  type PayoutBalance,
  type PayoutBatch,
} from "../commerce/payoutStore.js";

const money = (n: number) => `${n.toLocaleString("en-US")} R$`;
const noMentions = { parse: [] as [] };
const logChannelId = () => config.channels.payoutLogs;
const privateFlags = MessageFlags.Ephemeral;
const prefix = "rd:payout:";
const button = (id: string, label: string, disabled = false) =>
  new ButtonBuilder()
    .setCustomId(`${prefix}${id}`)
    .setLabel(label)
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(disabled);
const adjustCommand =
  (name: "add" | "remove") =>
  (sub: import("discord.js").SlashCommandSubcommandBuilder) =>
    sub
      .setName(name)
      .setDescription(
        `${name === "add" ? "Add to" : "Remove from"} a designer's outstanding payout.`,
      )
      .addUserOption((o) =>
        o
          .setName("designer")
          .setDescription("Designer or packer to adjust.")
          .setRequired(true),
      )
      .addIntegerOption((o) =>
        o
          .setName("amount")
          .setDescription("Robux to adjust.")
          .setMinValue(1)
          .setMaxValue(1000000000)
          .setRequired(true),
      )
      .addStringOption((o) =>
        o
          .setName("reason")
          .setDescription("Reason for the adjustment.")
          .setMinLength(1)
          .setMaxLength(300)
          .setRequired(true),
      );
export const payoutCommands = [
  new SlashCommandBuilder()
    .setName("payout")
    .setDescription("View and manage designer payouts.")
    .addSubcommand((s) =>
      s.setName("me").setDescription("View your own payout information."),
    )
    .addSubcommand((s) =>
      s
        .setName("view")
        .setDescription("View outstanding totals or one designer's payouts.")
        .addUserOption((o) =>
          o.setName("designer").setDescription("Designer to view."),
        ),
    )
    .addSubcommand(adjustCommand("add"))
    .addSubcommand(adjustCommand("remove"))
    .toJSON(),
];
export function isPayoutInteraction(
  i: import("discord.js").Interaction,
): i is ChatInputCommandInteraction | ButtonInteraction {
  return (
    (i.isChatInputCommand() && i.commandName === "payout") ||
    (i.isButton() && i.customId.startsWith(prefix))
  );
}
function hasRole(
  i: Pick<ChatInputCommandInteraction | ButtonInteraction, "member">,
  id: string,
): boolean {
  const roles = i.member?.roles;
  return (
    !!roles && (Array.isArray(roles) ? roles.includes(id) : roles.cache.has(id))
  );
}
export const canManagePayout = (
  i: Pick<ChatInputCommandInteraction | ButtonInteraction, "member">,
) => hasRole(i, config.roles.executivesBoard);
export function payoutInfoPayload(
  balance: PayoutBalance,
  own: boolean,
  emojis: EmojiMap = {},
) {
  const outstanding = emojiMention(emojis.clipboard) || "•";
  const completed = emojiMention(emojis.payment) || "•";
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    allowedMentions: noMentions,
    components: [
      appendFooter(new ContainerBuilder()
        .clearAccentColor()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            own ? "## Your Payout Information" : "## Payout Information",
          ),
          new TextDisplayBuilder().setContent(
            own
              ? "You're now viewing your sales and payout information. If you have any questions about your payouts, please contact us."
              : `You're viewing payout information for <@${balance.designer}>.`,
          ),
          new TextDisplayBuilder().setContent(
            `${outstanding} **Outstanding Payouts:** ${money(balance.outstanding)} (${balance.outstandingCount})\n${completed} **Completed Payouts:** ${money(balance.completed)} (${balance.completedCount})`,
          ),
        )),
    ],
    files: [footerFile()],
  };
}
function notice(title: string, body: string, buttons?: ButtonBuilder[]) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    allowedMentions: noMentions,
    components: [appendFooter(buildNoticeContainer({ title, body, buttons }))],
    files: [footerFile()],
  };
}
function longNotice(
  title: string,
  body: string,
  filename: string,
  buttons?: ButtonBuilder[],
  fileText = body,
) {
  if (body.length <= 3500) return notice(title, body, buttons);
  const container = buildNoticeContainer({
    title,
    body: "The full list is attached below.",
    buttons,
  });
  container.addFileComponents(
    new FileBuilder().setURL(`attachment://${filename}`),
  );
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    allowedMentions: noMentions,
    components: [appendFooter(container)],
    files: [footerFile(),
      new AttachmentBuilder(Buffer.from(fileText, "utf8"), { name: filename }),
    ],
  };
}
async function privateLog(client: Client) {
  const channel = await client.channels.fetch(logChannelId());
  if (
    channel?.type !== ChannelType.GuildText ||
    channel.guildId !== config.guildId
  )
    throw new Error("Payout log channel is unavailable. No changes made.");
  const everyone = channel.permissionsFor(channel.guild.roles.everyone);
  const bot = channel.guild.members.me;
  if (
    !everyone ||
    everyone.has(PermissionFlagsBits.ViewChannel) ||
    !bot ||
    !channel
      .permissionsFor(bot)
      ?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.AttachFiles,
      ])
  )
    throw new Error(
      "Payout log must be staff-only and allow the bot to send messages and files. No changes made.",
    );
  return channel;
}
export function auditPayload(audit: PayoutAudit) {
  const footer = `\n-# Logged at <t:${Math.floor(audit.createdAt / 1000)}:F> • ${audit.id}`;
  if (audit.kind !== "settle")
    return notice(
      audit.kind === "add" ? "Payout Added" : "Payout Removed",
      `**Designer:** <@${audit.designer}>\n**Staff:** <@${audit.actor}>\n**Initial Amount:** ${money(audit.before)}\n**Amount ${audit.kind === "add" ? "Added" : "Removed"}:** ${money(audit.amount)}\n**Final Amount:** ${money(audit.after)}\n**Reason:** ${escapeMarkdown(audit.reason)}${footer}`,
    );
  const lines = audit.members.map(
    (m) =>
      `<@${m.designer}> — ${m.username} (\`${m.robloxId}\`) — ${money(m.amount)}`,
  );
  return longNotice(
    "Payouts Recorded",
    `**Staff:** <@${audit.actor}>\n**Batch:** ${audit.batchId}\n**Recipients:** ${audit.members.length}\n**Total Paid Out:** ${money(audit.total)}\n\n${lines.join("\n")}${footer}`,
    `payout-${audit.id}.txt`,
  );
}
let flushing = false;
export async function flushPayoutAudits(client: Client): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    const pending = await withPayoutLedger(
      (l) => l.audits.filter((a) => !a.messageId),
      false,
    );
    if (!pending.length) return;
    const channel = await privateLog(client);
    for (const audit of pending) {
      const message = await channel.send({
        ...auditPayload(audit),
        nonce: `payout-${audit.id}`.slice(0, 25),
        enforceNonce: true,
      });
      await withPayoutLedger((l) => {
        const saved = l.audits.find((a) => a.id === audit.id);
        if (saved) saved.messageId = message.id;
      }, false);
    }
  } finally {
    flushing = false;
  }
}
export function startPayoutMaintenance(client: Client): void {
  const sweep = () =>
    void flushPayoutAudits(client).catch((e) =>
      console.error(
        "Payout audit pending:",
        e instanceof Error ? e.message : "Unknown error",
      ),
    );
  const timer = setInterval(sweep, 60_000);
  timer.unref();
  sweep();
}
type View = {
  actor: string;
  revision: string;
  accounts: PayoutAccount[];
  total: number;
  expires: number;
};
const views = new Map<string, View>();
function newView(view: View) {
  for (const [id, v] of views)
    if (v.expires <= Date.now() || v.actor === view.actor) views.delete(id);
  const id = randomBytes(12).toString("hex");
  views.set(id, view);
  return id;
}
async function viewAll(i: ChatInputCommandInteraction) {
  const state = await withPayoutLedger((l) => ({
    revision: payoutRevision(l),
    pending: balances(l).filter((b) => b.outstanding > 0),
    batch: l.pendingBatch,
  }));
  if (state.batch) {
    await i.editReply(batchPayload(state.batch));
    return;
  }
  if (!state.pending.length) {
    await i.editReply(
      notice("Outstanding Payouts", "There are no outstanding payouts."),
    );
    return;
  }
  const accounts: PayoutAccount[] = [];
  const lines: string[] = [];
  for (const balance of state.pending) {
    let account: PayoutAccount | undefined;
    try {
      const id = await dockLinkedRobloxId(balance.designer);
      if (id && /^\d{1,20}$/.test(id)) {
        const username = await robloxUsername(id);
        if (username)
          account = { designer: balance.designer, robloxId: id, username };
      }
    } catch {
      /* Never substitute an unverified account. */
    }
    if (account) {
      accounts.push(account);
      lines.push(
        `**${escapeMarkdown(account.username)}** (\`${account.robloxId}\`) - ${money(balance.outstanding)}\n-# <@${balance.designer}>`,
      );
    } else
      lines.push(
        `**<@${balance.designer}>** (Roblox link unavailable) - ${money(balance.outstanding)}`,
      );
  }
  const total = state.pending.reduce((n, b) => n + b.outstanding, 0);
  const ready =
    accounts.length === state.pending.length &&
    new Set(accounts.map((a) => a.robloxId)).size === accounts.length;
  const id = newView({
    actor: i.user.id,
    revision: state.revision,
    accounts,
    total,
    expires: Date.now() + 10 * 60_000,
  });
  const header = `**Outstanding Total:** ${money(total)} • ${state.pending.length} recipients\n\n`;
  const warning = ready
    ? "\n\n-# Review historical sales and any prior manual payouts first. Prepare Payouts freezes this list for manual payment; Paid Out All records it only after you have paid every recipient."
    : "\n\n-# Resolve missing or duplicate Roblox links before preparing payouts.";
  await i.editReply(
    longNotice(
      "Outstanding Payouts",
      header + lines.join("\n") + warning,
      `payout-view-${id}.txt`,
      [
        button(`export:${id}`, "Prepare Payouts", !ready),
        button(`review:${id}`, "Paid Out All", true),
      ],
    ),
  );
}
export function batchPayload(batch: PayoutBatch) {
  const lines = batch.members.map(
    (m) =>
      `**${escapeMarkdown(m.username)}** (\`${m.robloxId}\`) - ${money(m.amount)}`,
  );
  const body = `**Batch:** ${batch.id}\n**Total:** ${money(batch.total)} • ${batch.members.length} recipients\n\n${lines.join("\n")}\n\nPay these recipients manually in Roblox. **Do not pay this batch twice.** Only press Paid Out All after every recipient has received the listed amount.`;
  return {
    ...longNotice("Payout Batch", body, `payout-${batch.id}.txt`, [
      button(`reviewBatch:${batch.id}`, "Paid Out All"),
      button(`cancelBatch:${batch.id}`, "Cancel Unpaid Batch"),
    ]),
    attachments: [],
  };
}
async function settleButton(i: ButtonInteraction) {
  if (!canManagePayout(i)) {
    await i.reply({
      content: "Only the Executive Board can manage payouts.",
      flags: privateFlags,
    });
    return;
  }
  const [, , action, id] = i.customId.split(":");
  if (!id) {
    await i.reply({ content: "Invalid payout action.", flags: privateFlags });
    return;
  }
  if (action === "export") {
    const view = views.get(id);
    if (!view || view.actor !== i.user.id || view.expires <= Date.now()) {
      await i.reply({
        content: "This payout view expired. Run /payout view again.",
        flags: privateFlags,
      });
      return;
    }
    views.delete(id);
    await i.deferUpdate();
    try {
      await privateLog(i.client);
      for (const account of view.accounts)
        if ((await dockLinkedRobloxId(account.designer)) !== account.robloxId)
          throw new Error("A Roblox link changed. Review /payout view again.");
      const funds = await getGroupFunds();
      if (funds < view.total)
        throw new Error(
          `Available group funds (${money(funds)}) are below the payout total (${money(view.total)}). Pending funds cannot be paid yet.`,
        );
      const batch = await withPayoutLedger((l) =>
        preparePayoutBatch(l, {
          id: i.id,
          actor: i.user.id,
          revision: view.revision,
          accounts: view.accounts,
          createdAt: Date.now(),
        }),
      );
      await i.editReply(batchPayload(batch));
    } catch (e) {
      await i.editReply(
        notice(
          "Payouts",
          e instanceof Error ? e.message : "Unable to prepare payout batch.",
        ),
      );
    }
    return;
  }
  const batch = await withPayoutLedger((l) => l.pendingBatch, false);
  if (!batch || batch.id !== id) {
    await i.reply({
      content: "This payout batch is no longer active. Run /payout view.",
      flags: privateFlags,
    });
    return;
  }
  if (action === "reviewBatch" || action === "cancelBatch") {
    const cancel = action === "cancelBatch";
    await i.reply({
      flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2],
      allowedMentions: noMentions,
      components: [
        appendFooter(buildNoticeContainer({
          title: cancel ? "Cancel Unpaid Batch?" : "Confirm Payout Settlement",
          body: cancel
            ? "Confirm only if no Robux has been transferred from this batch. A partially paid batch must be reconciled by staff before cancelling."
            : `Have all **${batch.members.length} recipients** received the full **${money(batch.total)}** from batch ${batch.id}? This only records the payment and clears the recorded batch balances. New earnings are not cleared.`,
          buttons: [
            button(
              `${cancel ? "cancelConfirm" : "confirmBatch"}:${id}`,
              cancel ? "Confirm Nothing Paid" : "Confirm Paid Out All",
            ),
          ],
        })),
      ],
      files: [footerFile()],
    });
    return;
  }
  if (action !== "confirmBatch" && action !== "cancelConfirm") {
    await i.reply({
      content: "Run /payout view to manage the active batch.",
      flags: privateFlags,
    });
    return;
  }
  await i.deferUpdate();
  try {
    await privateLog(i.client);
    if (action === "cancelConfirm") {
      await withPayoutLedger((l) => cancelPayoutBatch(l, id));
      await i.editReply(
        notice("Payouts", "Unpaid batch cancelled. No balances changed."),
      );
      return;
    }
    const audit = await withPayoutLedger((l) =>
      settlePayouts(l, {
        id: i.id,
        actor: i.user.id,
        batchId: id,
        createdAt: Date.now(),
      }),
    );
    await i.editReply(
      notice(
        "Payouts Recorded",
        `Recorded **${money(batch.total)}** for **${batch.members.length} recipients**. Their batch outstanding balances were cleared; new earnings remain outstanding.\n-# Audit: ${audit.id}`,
      ),
    );
    void flushPayoutAudits(i.client).catch((e) =>
      console.error(
        "Payout audit pending:",
        e instanceof Error ? e.message : "Unknown error",
      ),
    );
  } catch (e) {
    await i.editReply(
      notice(
        "Payouts",
        e instanceof Error
          ? e.message
          : "Unable to record settlement. Review /payout view before retrying.",
      ),
    );
  }
}
export async function handlePayoutInteraction(
  i: ChatInputCommandInteraction | ButtonInteraction,
  emojis: EmojiMap,
): Promise<void> {
  if (i.guildId !== config.guildId) return;
  if (i.isButton()) {
    await settleButton(i);
    return;
  }
  const action = i.options.getSubcommand();
  if (
    action === "me"
      ? !(hasRole(i, serviceConfig.designerRole) || hasRole(i, config.applications.packerAccessRole))
      : !canManagePayout(i)
  ) {
    await i.reply({
      content:
        action === "me"
          ? "Only designers and packers can use this command."
          : "Only the Executive Board can manage payouts.",
      flags: privateFlags,
    });
    return;
  }
  await i.deferReply({ flags: privateFlags });
  try {
    const target = action === "me" ? i.user : i.options.getUser("designer");
    if (action === "view" && !target) {
      await viewAll(i);
      return;
    }
    if (!target) throw new Error("Select a designer.");
    if (action === "me" || action === "view") {
      const balance = await withPayoutLedger((l) => balanceFor(l, target.id));
      await i.editReply(payoutInfoPayload(balance, action === "me", emojis));
      return;
    }
    if (action !== "add" && action !== "remove")
      throw new Error("Unknown payout command.");
    if (target.bot) throw new Error("Cannot adjust a bot's payout.");
    await privateLog(i.client);
    const audit = await withPayoutLedger((l) =>
      adjustPayout(l, {
        id: i.id,
        actor: i.user.id,
        designer: target.id,
        kind: action,
        amount: i.options.getInteger("amount", true),
        reason: i.options.getString("reason", true),
        createdAt: Date.now(),
      }),
    );
    if (audit.kind === "settle") throw new Error("Unexpected adjustment type.");
    await i.editReply(
      notice(
        "Payout Updated",
        `**Designer:** <@${target.id}>\n**Initial Amount:** ${money(audit.before)}\n**Amount ${action === "add" ? "Added" : "Removed"}:** ${money(audit.amount)}\n**Final Amount:** ${money(audit.after)}\n**Reason:** ${escapeMarkdown(audit.reason)}`,
      ),
    );
    void flushPayoutAudits(i.client).catch((e) =>
      console.error(
        "Payout audit pending:",
        e instanceof Error ? e.message : "Unknown error",
      ),
    );
  } catch (e) {
    await i.editReply(
      notice(
        "Payouts",
        e instanceof Error ? e.message : "Unable to process payout command.",
      ),
    );
  }
}
