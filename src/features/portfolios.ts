/** Public portfolio forum posts, with durable ownership and bot-enforced posting rules. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AttachmentBuilder,
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Client,
  type GuildMember,
  type Message,
} from "discord.js";
import { config } from "../core/config.js";
import { projectPath } from "../core/state.js";

const fields = ["Liveries", "Clothing", "Graphics", "Development"] as const;
export function portfolioTags(selected: readonly string[]): string[] {
  return fields
    .filter((field) => selected.includes(field))
    .map((field) => config.portfolios.tags[field]);
}
export function portfolioTitle(name: string): string {
  return `${name.trim().slice(0, 88) || "Designer"}'s Portfolio`;
}
const command = new SlashCommandBuilder()
  .setName("portfolio")
  .setDescription("Manage designer portfolios")
  .addSubcommand((sub) => {
    sub
      .setName("create")
      .setDescription("Create a designer's portfolio")
      .addUserOption((o) =>
        o.setName("user").setDescription("Portfolio owner").setRequired(true),
      );
    for (const field of fields)
      sub.addBooleanOption((o) =>
        o
          .setName(field.toLowerCase())
          .setDescription(`Apply the ${field} tag`)
          .setRequired(true),
      );
    return sub;
  })
  .addSubcommand((sub) =>
    sub
      .setName("remove")
      .setDescription("Delete a designer's portfolio and its posts")
      .addUserOption((o) =>
        o.setName("user").setDescription("Portfolio owner").setRequired(true),
      ),
  );
export const portfolioCommands = [command.toJSON()];
export function portfolioAllowed(
  i: Pick<ChatInputCommandInteraction, "guildId" | "member">,
): boolean {
  const roles = i.member?.roles;
  return (
    i.guildId === config.guildId &&
    !!roles &&
    (Array.isArray(roles)
      ? roles.includes(config.roles.executivesBoard)
      : roles.cache.has(config.roles.executivesBoard))
  );
}
type Entry = { threadId: string; ownerId: string };
type Ledger = Record<string, Entry>;
const file = projectPath("data", "portfolios.json");
async function load(): Promise<Ledger> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Ledger;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
}
async function save(data: Ledger) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(`${file}.tmp`, file);
}
let queue = Promise.resolve();
function locked<T>(work: () => Promise<T>): Promise<T> {
  const task = queue.then(work);
  queue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}
function missing(e: unknown) {
  return Number((e as { code?: unknown })?.code) === 10003;
}
async function fetchThread(client: Client, id: string) {
  const thread = await client.channels.fetch(id, { force: true }).catch((e) => {
    if (missing(e)) return null;
    throw e;
  });
  if (!thread) return null;
  if (
    !thread.isThread() ||
    thread.parentId !== config.channels.portfolios ||
    thread.guildId !== config.guildId
  )
    throw new Error("Saved portfolio points outside the configured forum.");
  return thread;
}
export async function ensurePortfolio(
  client: Client,
  member: GuildMember,
  selected: readonly string[],
): Promise<string> {
  return locked(async () => {
    if (member.guild.id !== config.guildId || member.user.bot)
      throw new Error(
        "Portfolio owner must be a human member of the configured server.",
      );
    const data = await load();
    const existing = data[member.id];
    if (existing) {
      const thread = await fetchThread(client, existing.threadId);
      if (thread) return thread.id;
      delete data[member.id];
      await save(data);
    }
    const forum = await client.channels.fetch(config.channels.portfolios);
    if (
      !forum ||
      forum.type !== ChannelType.GuildForum ||
      forum.guildId !== config.guildId
    )
      throw new Error(
        "Configured portfolio channel is not a forum in this server.",
      );
    const tags = portfolioTags(selected);
    if (tags.some((id) => !forum.availableTags.some((tag) => tag.id === id)))
      throw new Error("One or more configured portfolio tags are missing.");
    const bot = await forum.guild.members.fetchMe();
    if (
      !forum
        .permissionsFor(bot)
        ?.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.SendMessagesInThreads,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.ManageMessages,
          PermissionFlagsBits.ManageThreads,
        ])
    )
      throw new Error(
        "Bot needs forum posting, attachment, Manage Messages and Manage Threads permissions.",
      );
    if (
      !forum
        .permissionsFor(member)
        ?.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessagesInThreads,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.EmbedLinks,
        ])
    )
      throw new Error(
        "Portfolio owner needs View Channel, Send Messages in Threads, Attach Files and Embed Links in the forum.",
      );
    const thread = await forum.threads.create({
      name: portfolioTitle(member.displayName),
      appliedTags: tags,
      message: {
        content: `Portfolio owner: <@${member.id}>`,
        allowedMentions: { parse: [] },
        files: [
          new AttachmentBuilder(projectPath(config.assets.portfolioBanner)),
        ],
      },
      reason: `Designer portfolio for ${member.id}`,
    });
    data[member.id] = { ownerId: member.id, threadId: thread.id };
    try {
      await save(data);
    } catch (e) {
      await thread
        .delete("Portfolio ownership could not be saved")
        .catch(console.error);
      throw e;
    }
    return thread.id;
  });
}
export async function removePortfolio(
  client: Client,
  ownerId: string,
): Promise<boolean> {
  return locked(async () => {
    const data = await load();
    const entry = data[ownerId];
    if (!entry) return false;
    const thread = await fetchThread(client, entry.threadId);
    if (thread) await thread.delete(`Portfolio removed for ${ownerId}`);
    delete data[ownerId];
    await save(data);
    return true;
  });
}
export async function handlePortfolioCommand(i: ChatInputCommandInteraction) {
  if (!portfolioAllowed(i))
    return void (await i.reply({
      content: "Only the Executive Board can manage portfolios.",
      flags: MessageFlags.Ephemeral,
    }));
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const user = i.options.getUser("user", true);
  try {
    if (i.options.getSubcommand() === "remove") {
      await i.editReply(
        (await removePortfolio(i.client, user.id))
          ? "Portfolio removed."
          : "No managed portfolio exists for this user.",
      );
      return;
    }
    const guild = await i.client.guilds.fetch(config.guildId);
    const member = await guild.members.fetch(user.id);
    const selected = fields.filter((field) =>
      i.options.getBoolean(field.toLowerCase(), true),
    );
    const id = await ensurePortfolio(i.client, member, selected);
    await i.editReply({
      content: `Portfolio ready: <#${id}>`,
      allowedMentions: { parse: [] },
    });
  } catch (e) {
    console.error("Portfolio command:", e);
    await i.editReply(
      "Unable to manage this portfolio. Check the forum, tag IDs, permissions and bot logs.",
    );
  }
}
/** Forum threads have no independent permission overwrites. Remove non-owner posts while online. */
export async function handlePortfolioMessage(
  message: Message,
): Promise<boolean> {
  if (
    message.guildId !== config.guildId ||
    !message.channel.isThread() ||
    message.channel.parentId !== config.channels.portfolios
  )
    return false;
  const data = await load();
  const entry = Object.values(data).find(
    (e) => e.threadId === message.channelId,
  );
  if (!entry) return false;
  if (
    message.author.id !== entry.ownerId &&
    message.author.id !== message.client.user?.id
  )
    await message.delete();
  return true;
}
