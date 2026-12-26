import {
  ActivityType,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  type ButtonInteraction,
  type GuildTextBasedChannel,
  type StringSelectMenuInteraction,
} from "discord.js";

import "dotenv/config";
import { openSupport, handleSupportPrefix, isSupportInteraction, handleSupportInteraction } from "./support.js";
import { refreshAffiliatesPanel } from "./affiliates.js";
import { handlePrefixCommand, handleUtilityCommand, isUtilityCommand, utilityCommands } from "./commands.js";
import { config } from "./config.js";
import {
  dashboardIds,
  informationIndex,
  refreshDashboard,
  resetDashboardSelect,
} from "./dashboard.js";
import { DockApiError, getDockKeyInfo } from "./dock.js";
import { policyDocuments } from "./policies.js";
import { emojiMention, syncGuildEmojis, type EmojiMap } from "./emojis.js";
import { loadState, updateState } from "./state.js";
import { ephemeralContainerEdit, ephemeralContainerReply } from "./ui.js";
import { checkWelcomeChannel, handleMemberJoin } from "./welcome.js";
import {
  handleVerificationButton,
  refreshVerificationPanel,
  resumePendingVerifications,
  verificationIds,
} from "./verification.js";
import {
  handleEmbedInteraction,
  isEmbedInteraction,
  registerEmbedCommands,
} from "./embeds/builder.js";
import { checkPackageLogChannel, handlePackageInteraction, isPackageInteraction, publishPackageRequestPanel, startPackageMaintenance } from "./packages.js";

const token = process.env.DISCORD_TOKEN?.trim() || process.env.BOT_TOKEN?.trim();


if (!token) {
  console.error("Missing DISCORD_TOKEN. Add it to a .env file in the project root.");
  process.exit(1);
}


if (!process.env.DOCK_API_KEY || !process.env.DOCK_PID) {
  console.warn("Missing DOCK_API_KEY or DOCK_PID. Panels can post, but Dock verification requires these settings.");
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

let emojis: EmojiMap = {};

async function startupTask(name: string, task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    console.error(`${name}:`, formatError(error));
  }
}

async function fetchPanelChannel(readyClient: Client, channelId: string) {
  const channel = await readyClient.channels.fetch(channelId);
  if (!channel || channel.type !== ChannelType.GuildText) {
    throw new Error(`Channel ${channelId} is missing or is not a text channel.`);
  }
  return channel;
}

async function refreshSavedPanel(
  readyClient: Client,
  channelId: string,
  stateKey: "dashboardMessageId" | "verificationMessageId" | "affiliatesMessageId",
  refresh: (channel: GuildTextBasedChannel, emojis: EmojiMap, messageId?: string) => Promise<{ id: string }>,
): Promise<void> {
  const channel = await fetchPanelChannel(readyClient, channelId);
  if (channel.guildId !== config.guildId) {
    throw new Error(`Channel ${channelId} belongs to server ${channel.guildId}, not ${config.guildId}.`);
  }
  const state = await loadState();
  const message = await refresh(channel, emojis, state[stateKey]);
  await updateState((current) => ({ ...current, [stateKey]: message.id }));
  console.log(`Panel ready in #${channel.name} (${channel.id}), message ${message.id}`);
}

client.once(Events.ClientReady, async (readyClient) => {
  readyClient.user.setPresence({ status: "online", activities: [{ type: ActivityType.Custom, name: "Reimaging your server.", state: "Reimaging your server." }] });
  console.log(`Logged in as ${readyClient.user.tag} (${readyClient.user.id}) | RD support tickets v8 | PID ${process.pid}`);

  console.log(`Configured guild: ${config.guildId}`);
  console.log(`Startup file: ${import.meta.url}`);
  console.log(`Working directory: ${process.cwd()}`);
  console.log(`Prefix commands enabled: ${client.options.intents.has(GatewayIntentBits.MessageContent)}`);
  console.log(`Funds role: ${config.commands.fundsRole || "NOT CONFIGURED"}`);
  console.log(`Listing channels: ${JSON.stringify(config.packages.listingChannels)}`);
  if (!readyClient.guilds.cache.has(config.guildId)) {
    console.warn(`Configured guild ${config.guildId} is not in the bot's guild cache. Check that the bot is in this server and that DISCORD_TOKEN belongs to the correct application.`);
  }

  await startupTask("Server state", async () => {
    await updateState((current) => {
      if (current.guildId && current.guildId !== config.guildId) {
        return { ...current, guildId: config.guildId, pendingVerifications: {} };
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

  await startupTask("Welcome channel", async () => {
    const guild = await readyClient.guilds.fetch(config.guildId);
    await checkWelcomeChannel(guild);
  });
  console.log(`Server Members Intent requested: ${client.options.intents.has(GatewayIntentBits.GuildMembers)}`);

  await startupTask("Dashboard panel", async () => {
    await refreshSavedPanel(readyClient, config.channels.dashboard, "dashboardMessageId", refreshDashboard);
  });
  await startupTask("Verification panel", async () => {
    await refreshSavedPanel(readyClient, config.channels.verification, "verificationMessageId", refreshVerificationPanel);
  });
  await startupTask("Package request panel", async () => {
    const channel = await fetchPanelChannel(readyClient, config.packages.requestPanelChannel);
    if (channel.guildId !== config.guildId) {
      throw new Error(`Channel ${channel.id} belongs to server ${channel.guildId}, not ${config.guildId}.`);
    }
    await publishPackageRequestPanel(readyClient);
    console.log(`Package request panel ready in #${channel.name} (${channel.id})`);
  });
  await startupTask("Affiliates panel", async () => {
    await refreshSavedPanel(readyClient, config.channels.affiliates, "affiliatesMessageId", refreshAffiliatesPanel);
  });

  await startupTask("Command registration", async () => {
    await registerEmbedCommands(token, readyClient.application.id, utilityCommands);
    console.log("Registered /embed, /tax, /funds and /credit");
  });

  await startupTask("Package log channel", () => checkPackageLogChannel(readyClient));
  startPackageMaintenance(readyClient);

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

client.on(Events.GuildMemberAdd, async (member) => {
  await handleMemberJoin(member, emojis);
});

client.on(Events.MessageCreate, message => {
  if (message.author.bot || message.guildId !== config.guildId) return;
  if (/^-(mc|tax|funds)(?:\s|$)/i.test(message.content.trim())) {
    console.log(`Prefix command received: ${message.content.trim().split(/\s+/)[0]} in ${message.channelId}`);
  }
  void (async () => { if (!await handleSupportPrefix(message)) await handlePrefixCommand(message, emojis); })().catch(async error => {
    console.error("Prefix command:", formatError(error));
    if (message.channel.isSendable()) await message.channel.send("Unable to run that command. Check the bot's channel permissions and terminal logs.").catch(() => undefined);
  });
});

const handledInteractions = new Set<string>();

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.guildId !== config.guildId || handledInteractions.has(interaction.id)) return;
  handledInteractions.add(interaction.id);
  const cleanup = setTimeout(() => handledInteractions.delete(interaction.id), 15 * 60 * 1000);
  cleanup.unref();
  const route = interaction.isChatInputCommand() ? interaction.commandName : "customId" in interaction ? interaction.customId : interaction.type;
  const receivedAt = Date.now();
  try {
    if (interaction.isChatInputCommand() && isUtilityCommand(interaction)) {
      await handleUtilityCommand(interaction, emojis);
      return;
    }
    if ((interaction.isButton() || interaction.isModalSubmit()) && isSupportInteraction(interaction)) {
      await handleSupportInteraction(interaction);
      return;
    }
    if (isEmbedInteraction(interaction)) {
      await handleEmbedInteraction(interaction);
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
    console.error(`Interaction ${route} (${Date.now() - receivedAt}ms):`, formatError(error));
    const code = Number((error as { code?: number | string })?.code);
    // Discord rejected or already accepted the acknowledgement. Never send another initial reply.
    if (code === 10062 || code === 40060) {
      console.warn(`Interaction acknowledgement failed: ${route}; event age ${Date.now() - interaction.createdTimestamp}ms; PID ${process.pid}. Check that only one bot instance is running.`);
      return;
    }
    if (!interaction.isRepliable()) return;
    if (code === 10008) {
      console.warn(`Interaction message no longer exists: ${route}. No second reply attempted.`);
      return;
    }
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(ephemeralContainerEdit({ title: "Something went wrong", body: "Please try again." }));
      } else if (!interaction.replied) {
        await interaction.reply(ephemeralContainerReply({ title: "Something went wrong", body: "Please try again." }));
      }
    } catch (replyError) {
      if (Number((replyError as { code?: number | string })?.code) === 10008) {
        console.warn(`Cannot edit a removed interaction message: ${route}. Original error: ${formatError(error)}`);
      } else {
        console.error("Unable to send interaction error response:", formatError(replyError));
      }
    }
  }
});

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
      ephemeralContainerReply({
        title: `${emojiMention(emojis.careers)} Careers`.trim(),
        body: `Careers will open from this dashboard. Pack applications currently live in <#${config.channels.packerApplication}>.`,
      }),
    );
  }
}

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
    const body = icon ? document.body.replace(/^# /, `# ${icon} `) : document.body;
    await interaction.editReply(ephemeralContainerEdit({ body }));
  }
  await resetDashboardSelect(interaction.message, emojis).catch(error => console.error("Dashboard reset:", formatError(error)));
}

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

client.on(Events.Error, (error) => {
  console.error("Discord client error:", formatError(error));
});

await client.login(token);