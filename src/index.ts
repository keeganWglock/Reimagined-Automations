import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  type ButtonInteraction,
  type GuildTextBasedChannel,
  type StringSelectMenuInteraction,
} from "discord.js";

import "dotenv/config";
import { refreshAffiliatesPanel } from "./affiliates.js";
import { config, setActiveGuildId } from "./config.js";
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
import { handlePackageInteraction, isPackageInteraction, publishPackageRequestPanel, packageCommands, startPackageMaintenance } from "./packages.js";

const token = process.env.DISCORD_TOKEN;
const clientId = process.env.DISCORD_CLIENT_ID;

if (!token) {
  console.error("Missing DISCORD_TOKEN. Add it to a .env file in the project root.");
  process.exit(1);
}

if (!clientId) {
  console.error("Missing DISCORD_CLIENT_ID. Add it to a .env file in the project root.");
  process.exit(1);
}

if (!process.env.DOCK_API_KEY || !process.env.DOCK_PID) {
  console.warn("Missing DOCK_API_KEY or DOCK_PID. Panels can post, but Dock verification requires these settings.");
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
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
  console.log(`Logged in as ${readyClient.user.tag}`);

  // Resolve the server from the configured channels, not an old saved server ID.
  const previousGuildId = config.guildId;
  let resolvedGuildId: string | undefined;
  for (const channelId of [config.channels.dashboard, config.packages.requestPanelChannel]) {
    try {
      const channel = await fetchPanelChannel(readyClient, channelId);
      resolvedGuildId = channel.guildId;
      break;
    } catch (error) {
      console.error(`Server lookup using channel ${channelId}:`, formatError(error));
    }
  }
  if (resolvedGuildId) {
    setActiveGuildId(resolvedGuildId);
  }
  if (previousGuildId !== config.guildId) {
    console.log(`Using configured panel server ${config.guildId} instead of ${previousGuildId}.`);
  }

  await startupTask("Server state", async () => {
    await updateState((current) => {
      const savedGuildId = current.guildId ?? previousGuildId;
      if (savedGuildId !== config.guildId) {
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
    await registerEmbedCommands(token, clientId, packageCommands);
    console.log("Registered /embed and package commands");
  });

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
  if (member.guild.id !== config.guildId || member.user.bot) return;
  try {
    if (!member.roles.cache.has(config.roles.unverified)) {
      await member.roles.add(config.roles.unverified, "Assign Unverified on join");
    }
  } catch (error) {
    console.error("Failed to assign Unverified on join:", formatError(error));
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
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
    console.error("Failed to handle interaction:", formatError(error));
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply(
        ephemeralContainerReply({
          title: "Something went wrong",
          body: "Please try again.",
        }),
      );
    } else if (interaction.isRepliable() && interaction.deferred) {
      await interaction.editReply(
        ephemeralContainerEdit({
          title: "Something went wrong",
          body: "Please try again.",
        }),
      );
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
    await interaction.reply(
      ephemeralContainerReply({
        title: `${emojiMention(emojis.support)} Contact Support`.trim(),
        body:
          "Support starts here. Tell a staff member what you need, and a dedicated assistance panel will be added next.",
      }),
    );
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
  const selected = interaction.values[0];
  const key = selected as keyof typeof informationIndex;
  const item = selected ? informationIndex[key] : undefined;
  if (!item) {
    await interaction.reply(
      ephemeralContainerReply({
        title: `${emojiMention(emojis.warning)} Information Index`.trim(),
        body: "That information page is not available yet.",
      }),
    );
  } else {
    const document = policyDocuments[key as keyof typeof policyDocuments];
    const icon = emojiMention(emojis[item.emoji]);
    const body = icon ? document.body.replace(/^# /, `# ${icon} `) : document.body;
    await interaction.reply(ephemeralContainerReply({ body }));
  }
  await resetDashboardSelect(interaction.message, emojis);
}

function formatError(error: unknown): string {
  if (error instanceof DockApiError) {
    return `${error.code ?? "DOCK_ERROR"}: ${error.message}`;
  }
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

client.on(Events.Error, (error) => {
  console.error("Discord client error:", error);
});

await client.login(token);