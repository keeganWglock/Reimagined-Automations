/**
 * Purpose: Defines utility slash commands and handles prefix commands for funds and credits.
 * Edit: Add command definitions and handlers together, then update registration in index.ts.
 * Stability: High: role checks and credit changes affect balances.
 * Data: Credit entries in data/packages.json; other commands are read-only.
 * Debug: Check command role, target ID, and audit log result.
 */
import {
  AttachmentBuilder,
  ContainerBuilder,
  TextDisplayBuilder,
  FileBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Message,
} from "discord.js";
import { appendFooter, footerFile } from "../core/branding.js";
import { config } from "../core/config.js";
import { emojiMention, type EmojiMap } from "../core/emojis.js";
import {
  chargedPrice,
  getGroupFunds,
  getGroupPendingFunds,
} from "../commerce/roblox.js";
import { changeCredits, getCreditAccount } from "../commerce/packages.js";
import { buildNoticeContainer, ephemeralContainerReply } from "../core/ui.js";

const number = (amount: number) => amount.toLocaleString("en-US");
const money = (amount: number) => `${number(amount)}R$`;
const hasRole = (roles: readonly string[] | undefined, id: string) =>
  Boolean(id && roles?.includes(id));

/** Create a credit command with its shared options. */
function creditCommand(name: string) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription("View and manage store credits.")
    .addSubcommand((command) =>
      command
        .setName("view")
        .setDescription("View your or another member's credits.")
        .addUserOption((option) =>
          option
            .setName("user")
            .setDescription("Member to view (authorized role only)."),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName("add")
        .setDescription("Add credits to a member.")
        .addUserOption((option) =>
          option
            .setName("user")
            .setDescription("Member receiving credits.")
            .setRequired(true),
        )
        .addIntegerOption((option) =>
          option
            .setName("amount")
            .setDescription("Credits to add.")
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(1000000),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName("remove")
        .setDescription("Remove credits from a member.")
        .addUserOption((option) =>
          option
            .setName("user")
            .setDescription("Member losing credits.")
            .setRequired(true),
        )
        .addIntegerOption((option) =>
          option
            .setName("amount")
            .setDescription("Credits to remove.")
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(1000000),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName("history")
        .setDescription("View a member's credit history.")
        .addUserOption((option) =>
          option
            .setName("user")
            .setDescription("Member whose history to view.")
            .setRequired(true),
        ),
    )
    .toJSON();
}

// Slash command definitions; add the matching handler branch below when editing.
export const utilityCommands = [
  new SlashCommandBuilder()
    .setName("funds")
    .setDescription("View the Roblox group funds.")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("tax")
    .setDescription("Calculate Roblox tax.")
    .addIntegerOption((option) =>
      option
        .setName("input")
        .setDescription("Robux amount before tax.")
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(1000000000),
    )
    .toJSON(),
  creditCommand("credit"),
];

/** Check whether a slash command belongs to the funds and credits commands. */
export function isUtilityCommand(
  interaction: ChatInputCommandInteraction,
): boolean {
  return utilityCommands.some(
    (command) => command.name === interaction.commandName,
  );
}

/** Show a Roblox amount after the configured purchase tax calculation. */
export function taxNotice(amount: number) {
  const net = Math.floor((amount * 70) / 100);
  return {
    title: "Tax Calculator",
    body: `• **Input Amount:** ${number(amount)}R\n• **Tax (30%):** ${number(amount - net)}R\n• **Calculated Amount:** ${number(net)}R`,
    footer: `To receive exactly ${number(amount)}R, the amount must be **${number(chargedPrice(amount))}R**.`,
  };
}

/** Build a notice intended for a public channel. */
function publicNotice(options: Parameters<typeof buildNoticeContainer>[0], withFooter = true) {
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [withFooter ? appendFooter(buildNoticeContainer(options)) : buildNoticeContainer(options)],
    files: withFooter ? [footerFile()] : [],
    allowedMentions: { parse: [] as [] },
  };
}

/** Build the private credit balance and purchase-history display. */
export function creditBalancePayload(
  userId: string,
  balance: number,
  past: number,
  emojis: EmojiMap,
) {
  const icon = emojiMention(emojis.payment) || "💳";
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [
      appendFooter(new ContainerBuilder()
        .clearAccentColor()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(`## ${icon} Credit Balance`),
          new TextDisplayBuilder().setContent(
            `You're now viewing the credits for **<@${userId}>**.`,
          ),
          new TextDisplayBuilder().setContent(
            `**Available Credits:** ${money(balance)}\n**Past Credits:** ${money(past)}`,
          ),
        )),
    ],
    files: [footerFile()],
    allowedMentions: { parse: [] as [] },
  };
}

/** Fetch the Roblox group balance for the funds response. */
export async function fundsNotice() {
  const available = await getGroupFunds();
  const pending = await getGroupPendingFunds().catch((error) => {
    console.warn(
      "Pending funds unavailable:",
      error instanceof Error ? error.message : "Unknown error",
    );
    return undefined;
  });
  return {
    title: "Group Funds",
    body: `**Available Funds:** ${money(available)}\n**Pending Funds:** ${pending === undefined ? "Unavailable — try again later" : money(pending)}`,
  };
}

/** Execute a funds or credits slash command after permission checks. */
export async function handleUtilityCommand(
  interaction: ChatInputCommandInteraction,
  emojis: EmojiMap,
): Promise<void> {
  if (!interaction.inGuild() || interaction.guildId !== config.guildId) return;
  const roles = interaction.member?.roles;
  const roleIds = Array.isArray(roles)
    ? roles
    : roles?.cache.map((role) => role.id);
  if (interaction.commandName === "tax") {
    await interaction.reply(
      publicNotice(taxNotice(interaction.options.getInteger("input", true))),
    );
    return;
  }
  if (interaction.commandName === "funds") {
    if (!hasRole(roleIds, config.commands.fundsRole)) {
      await interaction.reply(
        ephemeralContainerReply({
          title: "Group Funds",
          body: config.commands.fundsRole
            ? "You do not have permission to use this command."
            : "The funds role has not been configured in src/config.ts.",
        }),
      );
      return;
    }
    await interaction.deferReply();
    try {
      await interaction.editReply(publicNotice(await fundsNotice()));
    } catch (error) {
      console.error("Funds lookup:", error);
      await interaction.editReply(
        publicNotice({
          title: "Group Funds",
          body: "Unable to retrieve group funds. Check the Roblox account permissions and checkout configuration.",
        }),
      );
    }
    return;
  }
  const action = interaction.options.getSubcommand();
  const target = interaction.options.getUser("user") ?? interaction.user;
  const requiredRole =
    action === "add"
      ? config.commands.creditAddRole
      : action === "remove"
        ? config.commands.creditRemoveRole
        : action === "history"
          ? config.commands.creditHistoryRole
          : config.commands.creditViewOthersRole;
  if (
    (action !== "view" || target.id !== interaction.user.id) &&
    !hasRole(roleIds, requiredRole)
  ) {
    await interaction.reply(
      ephemeralContainerReply({
        title: "Credits",
        body: "You do not have permission to use this command.",
      }),
    );
    return;
  }
  if (action === "view") await interaction.deferReply();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (action === "add" || action === "remove") {
    const amount = interaction.options.getInteger("amount", true);
    try {
      const entry = await changeCredits(
        interaction.client,
        target.id,
        interaction.user.id,
        action,
        amount,
      );
      const notice = {
        title: action === "add" ? "Credits Added" : "Credits Removed",
        body: `**User:** <@${target.id}>\n**Processed by:** <@${entry.actorId}>\n**Initial Amount:** ${money(entry.before)}\n**Amount:** ${money(entry.amount)}\n**Final Amount:** ${money(entry.after)}`,
      };
      await interaction.editReply(publicNotice(notice));
      await target
        .send(publicNotice(notice))
        .catch((error) =>
          console.warn(
            `Could not DM credit adjustment to ${target.id}:`,
            error instanceof Error ? error.message : error,
          ),
        );
    } catch (error) {
      console.error("Credit adjustment:", error);
      await interaction.editReply(
        publicNotice({
          title: "Credits",
          body: "Unable to adjust credits. Check the balance and try again.",
        }),
      );
    }
    return;
  }
  const account = await getCreditAccount(target.id);
  if (action === "history") {
    const entries = account.history.map(
      (entry) =>
        `${entry.createdAt} | ${entry.kind} | ${money(entry.amount)} | ${money(entry.before)} → ${money(entry.after)} | Actor: ${entry.actorId}${entry.reference ? ` | Reference: ${entry.reference}` : ""}`,
    );
    entries.push(
      ...account.legacyOrders.map(
        (order) =>
          `${order.createdAt} | legacy purchase | ${money(order.amount)} | Order: ${order.id}`,
      ),
    );
    const files = entries.length
      ? [
          new AttachmentBuilder(
            Buffer.from(entries.sort().reverse().join("\n")),
            {
              name: `credit-history-${target.id}.txt`,
            },
          ),
        ]
      : [];
    const payload = publicNotice({
      title: "Credit History",
      body: `**User:** <@${target.id}>\n**Available Credits:** ${money(account.balance)}\n**Past Credits:** ${money(account.past)}\n${entries.length ? `${entries.length} recorded transactions. Full history attached.` : "No recorded transactions."}`,
      footer:
        "Adjustments made before history tracking was installed may not be available.",
    });
    if (files.length)
      payload.components[0]?.addFileComponents(
        new FileBuilder().setURL(
          `attachment://credit-history-${target.id}.txt`,
        ),
      );
    await interaction.editReply({ ...payload, files });
    return;
  }
  await interaction.editReply(
    creditBalancePayload(target.id, account.balance, account.past, emojis),
  );
}

const plainNotice = (options: Parameters<typeof buildNoticeContainer>[0]) => publicNotice(options, false);

/** Execute a supported message-prefix command. */
export async function handlePrefixCommand(
  message: Message,
  emojis: EmojiMap,
): Promise<void> {
  if (
    message.author.bot ||
    message.guildId !== config.guildId ||
    !message.guild ||
    !message.channel.isSendable()
  )
    return;
  const [command, ...args] = message.content.trim().split(/\s+/);
  if (!command) return;
  switch (command.toLowerCase()) {
    case "-mc": {
      const members = emojiMention(emojis.personnel) || "👥";
      const boosters = emojiMention(emojis.booster) || "💎";
      // Discord reports the total number of boost subscriptions, not unique boosters.
      const guild = message.guild;
      const boostCount = guild.premiumSubscriptionCount;
      await message.channel.send(
        plainNotice({
          body: `${members} **Members:** ${number(guild.memberCount)}\n${boosters} **Boosts:** ${boostCount == null ? "Unavailable" : number(boostCount)}`,
        }),
      );
      break;
    }
    case "-tax": {
      const amount = Number(args[0]);
      if (
        args.length !== 1 ||
        !/^\d+$/.test(args[0] ?? "") ||
        !Number.isSafeInteger(amount) ||
        amount < 1 ||
        amount > 1000000000
      ) {
        await message.reply(
          plainNotice({
            title: "Tax Calculator",
            body: "Usage: `-tax 100` (positive whole Robux amount).",
          }),
        );
        return;
      }
      await message.reply(plainNotice(taxNotice(amount)));
      break;
    }
    case "-funds": {
      if (
        !hasRole(
          message.member?.roles.cache.map((role) => role.id),
          config.commands.fundsRole,
        )
      ) {
        await message.reply(
          plainNotice({
            title: "Group Funds",
            body: config.commands.fundsRole
              ? "You do not have permission to use this command."
              : "The funds role has not been configured in src/config.ts.",
          }),
        );
        return;
      }
      try {
        await message.channel.send(plainNotice(await fundsNotice()));
      } catch (error) {
        console.error("Funds lookup:", error);
        await message.reply(
          plainNotice({
            title: "Group Funds",
            body: "Unable to retrieve group funds. Check the Roblox account permissions and checkout configuration.",
          }),
        );
      }
      break;
    }
  }
}
