/**
 * Purpose: Starts the Discord client, registers handlers, and refreshes startup panels.
 * Edit: Change event routing and startup order here; edit feature behavior in its own module.
 * Stability: Medium: integration entry point; changes affect most bot workflows.
 * Data: data/state.json; startup refreshes saved panel IDs.
 * Debug: Check startup task names, interaction ID, and route in PM2 logs.
 */
import {
  ActivityType,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  type ButtonInteraction,
  type GuildTextBasedChannel,
  type StringSelectMenuInteraction,
} from "discord.js";

import "dotenv/config";
import {
  openSupport,
  handleSupportPrefix,
  isSupportInteraction,
  handleSupportInteraction,
  syncSupportManagementAccess,
} from "./features/support.js";
import { refreshAffiliatesPanel } from "./features/affiliates.js";
import {
  handlePrefixCommand,
  handleUtilityCommand,
  isUtilityCommand,
  utilityCommands,
} from "./features/commands.js";
import { config } from "./core/config.js";
import { marketplaceCommands, isMarketInteraction, handleMarketInteraction, refreshMarketplacePanel, startMarketplaceMaintenance } from "./features/marketplace.js";
import { refreshReviewPanel, isReviewInteraction, handleReviewInteraction } from "./features/reviews.js";
import { portfolioCommands, handlePortfolioCommand, handlePortfolioMessage } from "./features/portfolios.js";
import { careersPayload, handleApplicationInteraction, handleApplicationMessage, isApplicationInteraction, refreshPackerApplication, startApplicationMaintenance } from "./features/applications.js";
import { startGroupPurchaseMonitor } from "./features/groupPurchases.js";
import {
  payoutCommands,
  isPayoutInteraction,
  handlePayoutInteraction,
  startPayoutMaintenance,
} from "./features/payouts.js";
import {
  dashboardIds,
  informationIndex,
  refreshDashboard,
  resetDashboardSelect,
} from "./features/dashboard.js";
import { DockApiError, getDockKeyInfo } from "./integrations/dock.js";
import {
  handleRobloxCookieInteraction,
  isRobloxCookieInteraction,
  startRobloxCookieMonitor,
} from "./integrations/robloxCookie.js";
import { policyDocuments } from "./core/policies.js";
import { emojiMention, syncGuildEmojis, type EmojiMap } from "./core/emojis.js";
import { loadState, updateState } from "./core/state.js";
import { debugEvent } from "./core/debug.js";
import { ephemeralContainerEdit, ephemeralContainerReply } from "./core/ui.js";
import { checkWelcomeChannel, handleMemberJoin } from "./features/welcome.js";
import {
  handleVerificationButton,
  refreshVerificationPanel,
  resumePendingVerifications,
  verificationIds,
} from "./features/verification.js";
import {
  handleEmbedInteraction,
  isEmbedInteraction,
  registerEmbedCommands,
} from "./embeds/builder.js";
import {
  checkPackageLogChannel,
  handlePackageInteraction,
  isPackageInteraction,
  publishPackageRequestPanel,
  startPackageMaintenance,
} from "./commerce/packages.js";

import {
  handleOrderInteraction,
  handleOrderMessage,
  isOrderInteraction,
  orderCommands,
  refreshServices,
  startOrderMaintenance,
  syncOrderManagementAccess,
  syncStatusIcons,
} from "./commerce/orders.js";

const token =
  process.env.DISCORD_TOKEN?.trim() || process.env.BOT_TOKEN?.trim();

if (!token) {
  console.error(
    "Missing DISCORD_TOKEN. Add it to a .env file in the project root.",
  );
  process.exit(1);
}

if (!process.env.DOCK_API_KEY || !process.env.DOCK_PID) {
  console.warn(
    "Missing DOCK_API_KEY or DOCK_PID. Panels can post, but Dock verification requires these settings.",
  );
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

let emojis: EmojiMap = {};

/** Run one startup job without preventing the remaining jobs from starting. */
async function startupTask(
  name: string,
  task: () => Promise<void>,
): Promise<void> {
  const started = Date.now();
  debugEvent("startup", "task_started", { phase: name });
  try {
    await task();
    debugEvent("startup", "task_finished", {
      phase: name,
      durationMs: Date.now() - started,
    });
  } catch (error) {
    console.error(`${name}:`, formatError(error));
    debugEvent("startup", "task_failed", {
      phase: name,
      durationMs: Date.now() - started,
    });
  }
}

/** Fetch a configured panel destination and require a guild text channel. */
async function fetchPanelChannel(readyClient: Client, channelId: string) {
  const channel = await readyClient.channels.fetch(channelId);
  if (!channel || channel.type !== ChannelType.GuildText) {
    throw new Error(
      `Channel ${channelId} is missing or is not a text channel.`,
    );
  }
  return channel;
}

/** Refresh a panel message and persist its new message ID. */
async function refreshSavedPanel(
  readyClient: Client,
  channelId: string,
  stateKey:
    "dashboardMessageId" | "verificationMessageId" | "affiliatesMessageId",
  refresh: (
    channel: GuildTextBasedChannel,
    emojis: EmojiMap,
    messageId?: string,
  ) => Promise<{ id: string }>,
): Promise<void> {
  const channel = await fetchPanelChannel(readyClient, channelId);
  if (channel.guildId !== config.guildId) {
    throw new Error(
      `Channel ${channelId} belongs to server ${channel.guildId}, not ${config.guildId}.`,
    );
  }
  const state = await loadState();
  const message = await refresh(channel, emojis, state[stateKey]);
  await updateState((current) => ({ ...current, [stateKey]: message.id }));
  console.log(
    `Panel ready in #${channel.name} (${channel.id}), message ${message.id}`,
  );
}

// Startup: restore state, sync emojis, verify destinations, and refresh panels.
client.once(Events.ClientReady, async (readyClient) => {
  // Check the Roblox cookie in the background so a failure can be reported even without a checkout.
  startRobloxCookieMonitor(readyClient);
  readyClient.user.setPresence({
    status: "online",
    activities: [
      {
        type: ActivityType.Custom,
        name: "Reimaging your server.",
        state: "Reimaging your server.",
      },
    ],
  });
  console.log(
    `Logged in as ${readyClient.user.tag} (${readyClient.user.id}) | RD marketplace and reviews v20 | PID ${process.pid}`,
  );

  console.log(`Configured guild: ${config.guildId}`);
  console.log(`Startup file: ${import.meta.url}`);
  console.log(`Working directory: ${process.cwd()}`);
  console.log(
    `Prefix commands enabled: ${client.options.intents.has(GatewayIntentBits.MessageContent)}`,
  );
  console.log(`Funds role: ${config.commands.fundsRole || "NOT CONFIGURED"}`);
  console.log(
    `Listing channels: ${JSON.stringify(config.packages.listingChannels)}`,
  );
  if (!readyClient.guilds.cache.has(config.guildId)) {
    console.warn(
      `Configured guild ${config.guildId} is not in the bot's guild cache. Check that the bot is in this server and that DISCORD_TOKEN belongs to the correct application.`,
    );
  }

  await startupTask("Server state", async () => {
    await updateState((current) => {
      if (current.guildId && current.guildId !== config.guildId) {
        return {
          ...current,
          guildId: config.guildId,
          pendingVerifications: {},
        };
      }
      return { ...current, guildId: config.guildId };
    });
  });

  await startupTask("Custom emoji sync", async () => {
    const guild = await readyClient.guilds.fetch(config.guildId);
    emojis = await syncGuildEmojis(guild);
    console.log(`Synced ${Object.keys(emojis).length} custom emojis`);
    await updateState((current) => ({ ...current, emojis }));
  });

  await startupTask("Service status emojis", async () => {
    const guild = await readyClient.guilds.fetch(config.guildId);
    await syncStatusIcons(guild);
  });
  await startupTask("Services panel", () => refreshServices(readyClient));
  await startupTask("Welcome channel", async () => {
    const guild = await readyClient.guilds.fetch(config.guildId);
    await checkWelcomeChannel(guild);
  });
  console.log(
    `Server Members Intent requested: ${client.options.intents.has(GatewayIntentBits.GuildMembers)}`,
  );

  await startupTask("Dashboard panel", async () => {
    await refreshSavedPanel(
      readyClient,
      config.channels.dashboard,
      "dashboardMessageId",
      refreshDashboard,
    );
  });
  await startupTask("Verification panel", async () => {
    await refreshSavedPanel(
      readyClient,
      config.channels.verification,
      "verificationMessageId",
      refreshVerificationPanel,
    );
  });
  await startupTask("Package request panel", async () => {
    const channel = await fetchPanelChannel(
      readyClient,
      config.packages.requestPanelChannel,
    );
    if (channel.guildId !== config.guildId) {
      throw new Error(
        `Channel ${channel.id} belongs to server ${channel.guildId}, not ${config.guildId}.`,
      );
    }
    await publishPackageRequestPanel(readyClient);
    console.log(
      `Package request panel ready in #${channel.name} (${channel.id})`,
    );
  });
  await startupTask("Affiliates panel", async () => {
    await refreshSavedPanel(
      readyClient,
      config.channels.affiliates,
      "affiliatesMessageId",
      refreshAffiliatesPanel,
    );
  });

  await startupTask("Command registration", async () => {
    await registerEmbedCommands(token, readyClient.application.id, [
      ...utilityCommands,
      ...orderCommands,
      ...payoutCommands,
      ...portfolioCommands,
      ...marketplaceCommands,
    ]);
    console.log(
      "Registered /embed, /tax, /funds, /credit, /servicestatus /payout and /portfolio",
    );
  });

  await startupTask("Packer application panel", () => refreshPackerApplication(readyClient));
  startApplicationMaintenance(readyClient);
  await startupTask("Marketplace panel", () => refreshMarketplacePanel(readyClient));
  await startupTask("Review dashboard", () => refreshReviewPanel(readyClient));
  startMarketplaceMaintenance(readyClient);
  await startupTask("Package log channel", () =>
    checkPackageLogChannel(readyClient),
  );
  await startupTask("Support ticket management permissions", async () => {
    await syncSupportManagementAccess(
      await readyClient.guilds.fetch(config.guildId),
    );
  });
  await startupTask("Order ticket management permissions", () =>
    syncOrderManagementAccess(readyClient),
  );
  startPackageMaintenance(readyClient);
  startOrderMaintenance(readyClient);
  startPayoutMaintenance(readyClient);
  startGroupPurchaseMonitor(readyClient);

  if (process.env.DOCK_API_KEY && process.env.DOCK_PID) {
    await startupTask("Dock key check", async () => {
      const keyInfo = await getDockKeyInfo();
      console.log(
        `Dock key ready: tier=${keyInfo.tier} remaining=${keyInfo.quota.requestsRemaining ?? "unknown"}/${keyInfo.quota.requestsLimit ?? "unknown"}`,
      );
      const state = await loadState();
      if (state.guildId === config.guildId) {
        await resumePendingVerifications(readyClient);
      }
    });
  }
});

// Member join: assign the starter role and send the welcome panel.
client.on(Events.GuildMemberAdd, async (member) => {
  await handleMemberJoin(member, emojis);
});

// Message commands: support ticket controls and utility prefix commands.
client.on(Events.MessageCreate, (message) => {
  if (message.guildId === config.guildId && message.channel.isThread() && message.channel.parentId === config.channels.portfolios) {
    void handlePortfolioMessage(message).catch(error => console.error("Portfolio moderation:", formatError(error)));
    return;
  }
  if (message.author.bot) return;
  if (!message.guildId) {
    void handleApplicationMessage(message).catch(async (error) => { console.error("Application DM:", formatError(error)); if (message.channel.isSendable()) await message.channel.send("Your application progress has been saved where possible. Open Careers to resume, or contact management if the problem continues.").catch(() => undefined); });
    return;
  }
  if (message.guildId !== config.guildId) return;
  if (
    /^-(mc|tax|funds|pr|completed|close|add|remove|rename|cr)(?:\s|$)/i.test(
      message.content.trim(),
    )
  ) {
    console.log(
      `Prefix command received: ${message.content.trim().split(/\s+/)[0]} in ${message.channelId}`,
    );
  }
  void (async () => {
    if (await handleOrderMessage(message)) return;
    if (await handleSupportPrefix(message)) return;
    if (/^-(add|remove|rename|cr)(?:\s|$)/i.test(message.content.trim())) {
      if (message.channel.isSendable())
        await message.channel.send(
          "This command is only available in an active Customer Relations support ticket.",
        );
      return;
    }
    await handlePrefixCommand(message, emojis);
  })().catch(async (error) => {
    console.error("Prefix command:", formatError(error));
    if (message.channel.isSendable())
      await message.channel
        .send(
          "Unable to run that command. Check the bot's channel permissions and terminal logs.",
        )
        .catch(() => undefined);
  });
});

const handledInteractions = new Set<string>();

// Interaction router: send each Discord component or command to its feature.
client.on(Events.InteractionCreate, async (interaction) => {
  const cookieInteraction = isRobloxCookieInteraction(interaction);
  const applicationInteraction = isApplicationInteraction(interaction);
  const reviewInteraction = isReviewInteraction(interaction);
  // Cookie recovery happens in a DM; all other bot controls remain guild-only.
  if (
    (!cookieInteraction && !applicationInteraction && !reviewInteraction && interaction.guildId !== config.guildId) ||
    handledInteractions.has(interaction.id)
  )
    return;
  handledInteractions.add(interaction.id);
  const cleanup = setTimeout(
    () => handledInteractions.delete(interaction.id),
    15 * 60 * 1000,
  );
  cleanup.unref();
  const route = interaction.isChatInputCommand()
    ? interaction.commandName
    : "customId" in interaction
      ? interaction.customId
      : interaction.type;
  const receivedAt = Date.now();
  try {
    if (
      cookieInteraction &&
      (interaction.isButton() || interaction.isModalSubmit())
    ) {
      await handleRobloxCookieInteraction(interaction);
      return;
    }
    if (reviewInteraction) {
      await handleReviewInteraction(interaction);
      return;
    }
    if (isMarketInteraction(interaction)) {
      await handleMarketInteraction(interaction);
      return;
    }
    if (applicationInteraction) {
      await handleApplicationInteraction(interaction);
      return;
    }
    if (interaction.isChatInputCommand() && interaction.commandName === "portfolio") {
      await handlePortfolioCommand(interaction);
      return;
    }
    if (isPayoutInteraction(interaction)) {
      await handlePayoutInteraction(interaction, emojis);
      return;
    }
    if (interaction.isChatInputCommand() && isUtilityCommand(interaction)) {
      await handleUtilityCommand(interaction, emojis);
      return;
    }
    if (
      (interaction.isButton() || interaction.isModalSubmit()) &&
      isSupportInteraction(interaction)
    ) {
      await handleSupportInteraction(interaction);
      return;
    }
    if (isEmbedInteraction(interaction)) {
      await handleEmbedInteraction(interaction);
      return;
    }
    if (isOrderInteraction(interaction)) {
      await handleOrderInteraction(interaction);
      return;
    }
    if (isPackageInteraction(interaction)) {
      await handlePackageInteraction(interaction);
      return;
    }
    if (interaction.isButton()) {
      await handleButton(interaction);
      return;
    }
    if (
      interaction.isStringSelectMenu() &&
      interaction.customId === dashboardIds.index
    ) {
      await handleInformationIndex(interaction);
    }
  } catch (error) {
    console.error(
      `Interaction ${interaction.id} ${route} (${Date.now() - receivedAt}ms):`,
      formatError(error),
    );
    const code = Number((error as { code?: number | string })?.code);
    // Discord rejected or already accepted the acknowledgement. Never send another initial reply.
    if (code === 10062 || code === 40060) {
      console.warn(
        `Interaction acknowledgement failed: ${route}; event age ${Date.now() - interaction.createdTimestamp}ms; PID ${process.pid}. Check that only one bot instance is running.`,
      );
      return;
    }
    if (!interaction.isRepliable()) return;
    if (code === 10008) {
      console.warn(
        `Interaction message no longer exists: ${route}. No second reply attempted.`,
      );
      return;
    }
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(
          ephemeralContainerEdit({
            title: "Something went wrong",
            body: "Please try again.",
          }),
        );
      } else if (!interaction.replied) {
        await interaction.reply(
          ephemeralContainerReply({
            title: "Something went wrong",
            body: "Please try again.",
          }),
        );
      }
    } catch (replyError) {
      if (Number((replyError as { code?: number | string })?.code) === 10008) {
        console.warn(
          `Cannot edit a removed interaction message: ${route}. Original error: ${formatError(error)}`,
        );
      } else {
        console.error(
          "Unable to send interaction error response:",
          formatError(replyError),
        );
      }
    }
  }
});

/** Route top-level dashboard, support, and verification buttons. */
async function handleButton(interaction: ButtonInteraction): Promise<void> {
  if (
    interaction.customId === verificationIds.start ||
    interaction.customId === verificationIds.continue ||
    interaction.customId === verificationIds.change
  ) {
    await handleVerificationButton(interaction, emojis);
    return;
  }
  if (interaction.customId === dashboardIds.support) {
    await openSupport(interaction);
    return;
  }
  if (interaction.customId === dashboardIds.careers) {
    await interaction.reply(
      { ...careersPayload(), flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral] },
    );
  }
}

/** Show the selected information document from the dashboard menu. */
async function handleInformationIndex(
  interaction: StringSelectMenuInteraction,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const selected = interaction.values[0];
  const key = selected as keyof typeof informationIndex;
  const item = selected ? informationIndex[key] : undefined;
  if (!item) {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: `${emojiMention(emojis.warning)} Information Index`.trim(),
        body: "That information page is not available yet.",
      }),
    );
  } else {
    const document = policyDocuments[key as keyof typeof policyDocuments];
    const icon = emojiMention(emojis[item.emoji]);
    const body = icon
      ? document.body.replace(/^# /, `# ${icon} `)
      : document.body;
    await interaction.editReply(ephemeralContainerEdit({ body }));
  }
  await resetDashboardSelect(interaction.message, emojis).catch((error) =>
    console.error("Dashboard reset:", formatError(error)),
  );
}

/** Turn an unknown error into a safe log message. */
function formatError(error: unknown): string {
  if (error instanceof DockApiError) {
    return `${error.code ?? "DOCK_ERROR"}: ${error.message}`;
  }
  if (error instanceof Error) {
    const code = (error as { code?: string | number }).code;
    return code ? `${code}: ${error.message}` : error.message;
  }
  return "Unknown error";
}

// Log gateway failures without taking down unrelated features.
client.on(Events.Error, (error) => {
  console.error("Discord client error:", formatError(error));
});

await client.login(token);