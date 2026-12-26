import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";

import "dotenv/config";
import { refreshAffiliatesPanel } from "./affiliates.js";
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
import { updateState } from "./state.js";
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
  console.error("Missing DOCK_API_KEY or DOCK_PID. Add them to a .env file in the project root.");
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});

let emojis: EmojiMap = {};

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);

  const keyInfo = await getDockKeyInfo();
  console.log(
    `Dock key ready: tier=${keyInfo.tier} remaining=${keyInfo.quota.requestsRemaining ?? "unknown"}/${keyInfo.quota.requestsLimit ?? "unknown"}`,
  );

  const guild = await readyClient.guilds.fetch(config.guildId);
  emojis = await syncGuildEmojis(guild);
  console.log(`Synced ${Object.keys(emojis).length} custom emojis`);

  await registerEmbedCommands(token, clientId, packageCommands);
  console.log("Registered /embed commands");

  await publishPackageRequestPanel(readyClient).catch(error => console.error("Package panel:", error));

  const state = await updateState((current) => current);

  const dashboardChannel = await readyClient.channels.fetch(config.channels.dashboard);
  if (!dashboardChannel || dashboardChannel.type !== ChannelType.GuildText) {
    console.error("Dashboard channel is missing or is not a text channel.");
  } else {
    const dashboardMessage = await refreshDashboard(dashboardChannel, emojis, state.dashboardMessageId);
    await updateState((current) => ({ ...current, dashboardMessageId: dashboardMessage.id }));
    console.log(`Dashboard ready in #${dashboardChannel.name}`);
  }

  const verificationChannel = await readyClient.channels.fetch(config.channels.verification);
  if (!verificationChannel || verificationChannel.type !== ChannelType.GuildText) {
    console.error("Verification channel is missing or is not a text channel.");
  } else {
    const verificationMessage = await refreshVerificationPanel(
      verificationChannel,
      emojis,
      state.verificationMessageId,
    );
    await updateState((current) => ({ ...current, verificationMessageId: verificationMessage.id }));
    console.log(`Verification ready in #${verificationChannel.name}`);
  }

  const affiliatesChannel = await readyClient.channels.fetch(config.channels.affiliates);
  if (!affiliatesChannel || affiliatesChannel.type !== ChannelType.GuildText) {
    console.error("Affiliates channel is missing or is not a text channel.");
  } else {
    const affiliatesMessage = await refreshAffiliatesPanel(affiliatesChannel, emojis, state.affiliatesMessageId);
    await updateState((current) => ({ ...current, affiliatesMessageId: affiliatesMessage.id }));
    console.log(`Affiliations ready in #${affiliatesChannel.name}`);
  }

  await updateState((current) => ({ ...current, emojis }));
  await resumePendingVerifications(readyClient);

  startPackageMaintenance(readyClient);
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