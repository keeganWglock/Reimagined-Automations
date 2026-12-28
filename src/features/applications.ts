/** Persistent employee DM applications and designer/packer modal applications. */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ChannelType,
  ContainerBuilder, FileBuilder, FileUploadBuilder, LabelBuilder, MediaGalleryBuilder,
  MediaGalleryItemBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits,
  SeparatorBuilder, SeparatorSpacingSize, StringSelectMenuBuilder, TextDisplayBuilder,
  TextInputBuilder, TextInputStyle, escapeMarkdown,
  type Attachment, type ButtonInteraction, type Client, type Interaction,
  type Message, type ModalSubmitInteraction,
} from "discord.js";
import { config } from "../core/config.js";
import { ensurePortfolio } from "./portfolios.js";
import { projectPath } from "../core/state.js";
import { appendFooter, artwork, artworkFile, footerFile } from "../core/branding.js";

const prefix = "rd:apply:";
export const designerFields = ["Liveries", "Clothing", "Graphics", "Development"] as const;
export const packerFields = ["Branding", "Clothing", "Liveries", "Development"] as const;
export const employeeQuestions = [
  "Why do you want to become an Employee within Reimagined Designs?",
  "Why should we pick you over other applicants?",
  "List your past experiences in detail. Include each community's name, member count, and your rank.",
  "How old are you?",
  "Do you understand that using AI, Grammarly, any rewrite feature, or copying and pasting during this application is prohibited and will result in an instant denial if discovered? Click Yes or No below.",
  "How do you handle stressful situations?",
] as const;
const agreementIndex = 4;
const ageIndex = 3;
const questionLimit = 500;
const noMentions = { parse: [] as [] };
const text = (s: string) => new TextDisplayBuilder().setContent(s);
const separator = (large = false) => new SeparatorBuilder().setDivider(true).setSpacing(large ? SeparatorSpacingSize.Large : SeparatorSpacingSize.Small);
const row = (...buttons: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
const button = (action: string, label: string, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(`${prefix}${action}`).setLabel(label).setStyle(style);
const safe = (s: string) => escapeMarkdown(s).replaceAll("@", "@\u200b");
const titleFor = (kind: ApplicationKind) => `${kind[0]!.toUpperCase()}${kind.slice(1)} Application`;
export type ApplicationKind = "employee" | "designer" | "packer";
export type ApplicationStatus = "offered" | "answering" | "submitted" | "approved" | "denied" | "cancelled";
type PortfolioFile = { name: string; relativePath: string; type: string };
export type Application = {
  id: string; userId: string; kind: ApplicationKind; status: ApplicationStatus;
  answers: { question: string; answer: string }[]; fields?: string[];
  files?: PortfolioFile[]; createdAt: number; decidedAt?: number; reviewer?: string; reason?: string;
  logMessageId?: string; portfolioMessageId?: string; reviewChannelId?: string; promptId?: string;
  notificationSent?: boolean; logUpdated?: boolean; portfolioPending?: boolean;
};
type Ledger = { applications: Record<string, Application>; packerPanelId?: string };
const file = projectPath("data", "applications.json");
async function load(): Promise<Ledger> {
  try { return JSON.parse(await readFile(file, "utf8")) as Ledger; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { applications: {} }; throw e; }
}
async function save(state: Ledger) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}
// Serialize all review and application state transitions in this single bot process.
let queue = Promise.resolve();
function locked<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => undefined).then(work);
  queue = next.then(() => undefined, () => undefined);
  return next;
}
export function applicationBlock(apps: Application[], userId: string, kind: ApplicationKind, now = Date.now()): Application | undefined {
  return apps.find(a => a.userId === userId && a.kind === kind && (
    ["offered", "answering", "submitted", "approved"].includes(a.status) ||
    (a.status === "denied" && now - (a.decidedAt ?? now) < config.applications.retryHours * 3600000)
  ));
}
function blockMessage(a: Application) {
  if (a.status === "denied") return `You may reapply <t:${Math.ceil(((a.decidedAt ?? Date.now()) + config.applications.retryHours * 3600000) / 1000)}:R>.`;
  if (a.status === "approved") return "Your application has already been accepted. Contact management if you need to reapply.";
  return "You already have an application awaiting review.";
}
function newApplication(userId: string, kind: ApplicationKind, status: ApplicationStatus): Application {
  return { id: randomBytes(12).toString("hex"), userId, kind, status, answers: [], createdAt: Date.now() };
}
function branded(container: ContainerBuilder, header?: string) {
  appendFooter(container);
  return { flags: MessageFlags.IsComponentsV2 as const, components: [container], files: [...(header ? [artworkFile(header)] : []), footerFile()], allowedMentions: noMentions };
}
function head(header?: string) {
  const c = new ContainerBuilder().clearAccentColor();
  if (header) c.addMediaGalleryComponents(artwork(header)).addSeparatorComponents(separator(true));
  return c;
}
function notice(title: string, body: string) { return branded(head().addTextDisplayComponents(text(`# ${title}\n${body}`))); }
export function careersPayload() {
  const header = config.assets.applicationBanner;
  return branded(head(header).addTextDisplayComponents(text(
    "# Careers\nThank you for your interest in joining our team! Apply for an employee position and start in Quality Assurance, with opportunities to progress into management.\n\n# Designer Application\nJoin our design team, earn commissions, and receive weekly payouts.\n\n**Requirements:**\n- Past experience\n- Active and professional\n- At least 13 years old\n- Join our [Roblox Community](" + config.links.robloxGroup + ") to receive payouts."
  )).addSeparatorComponents(separator()).addActionRowComponents(row(
    button("employee", "Employee Application").setEmoji({id:"1585905577995800688"}),
    button("designer", "Designer Application").setEmoji({id:"1585905133152116808"}),
  )), header);
}
export function packerPanelPayload() {
  const header = config.assets.packagesBanner;
  return branded(head(header).addTextDisplayComponents(text(
    "# <:unknown:1585905638498635847> Packer Application\n\n> Interested in selling your packages through Reimagined Designs? Review the information below and apply to join our packer team.\n\n<:unknown:1558757077378404456> **Packer Information**\n- Packers receive an 85% pay rate per package.\n- Configure your own packages.\n- Automatic sale logs and notifications."
  )).addSeparatorComponents(separator()).addActionRowComponents(row(button("packer", "Become a Packer").setEmoji({id:"1585905156120387645"}))), header);
}
export async function refreshPackerApplication(client: Client) {
  await locked(async () => {
    const channel = await client.channels.fetch(config.channels.packerApplication);
    if (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== config.guildId) throw new Error("Invalid packer application panel channel.");
    const state = await load();
    const existing = state.packerPanelId ? await channel.messages.fetch(state.packerPanelId).catch(() => null) : null;
    const payload = packerPanelPayload();
    const message = existing ? await existing.edit({ ...payload, attachments: [] }) : await channel.send(payload);
    state.packerPanelId = message.id;
    await save(state);
  });
}
export function employeeStartPayload(a: Application) {
  const header = config.assets.applicationBanner;
  return branded(head(header).addTextDisplayComponents(text(
    "# Employee Application\nThroughout this application you will be asked several questions. We ask that you answer honestly and in your own words. If you are caught lying, using AI or rewrite features, or copying answers, you will be instantly denied and employee blacklisted."
  )).addActionRowComponents(row(button(`start:${a.id}`, "Start Application"))), header);
}
/** Question prompts intentionally have no colored accent and keep Cancel below a separator. */
export function employeeQuestionPayload(a: Application) {
  const index = a.answers.length;
  const question = employeeQuestions[index];
  if (!question) throw new Error("Application is already complete.");
  const c = head().addTextDisplayComponents(text(`## Employee Application\n-# Question ${index+1} of ${employeeQuestions.length}`)).addSeparatorComponents(separator()).addTextDisplayComponents(text(`**${question}**`), text(index === agreementIndex ? "-# Select Yes or No below. Your answer will be saved and the next question will follow." : `-# Reply to this DM with your answer (up to ${questionLimit} characters). Your answer will be saved and the next question will follow.`)).addSeparatorComponents(separator());
  if (index === agreementIndex) c.addActionRowComponents(row(button(`answer:${a.id}:${index}:yes`, "Yes"), button(`answer:${a.id}:${index}:no`, "No")));
  c.addActionRowComponents(row(button(`cancel:${a.id}:${index}`, "Cancel Application")));
  return branded(c);
}
function input(id: string, label: string, max: number, required = true, short = false, description?: string) {
  const l = new LabelBuilder().setLabel(label).setTextInputComponent(new TextInputBuilder().setCustomId(id).setStyle(short ? TextInputStyle.Short : TextInputStyle.Paragraph).setRequired(required).setMaxLength(max));
  if (description) l.setDescription(description);
  return l;
}
function upload(label: string, required: boolean) {
  return new LabelBuilder().setLabel(label).setFileUploadComponent(new FileUploadBuilder().setCustomId("portfolio").setMinValues(required ? 1 : 0).setMaxValues(10).setRequired(required));
}
export function designerModal() {
  return new ModalBuilder().setCustomId(`${prefix}designer-form`).setTitle("Designer Application").addLabelComponents(
    input("experience", "What is your past experience?", 1200),
    input("motivation", "Why work for Reimagined Designs?", 1200, true, false, "Why do you want to work for Reimagined Designs?"),
    input("link", "Portfolio Link (optional)", 500, false, true),
    new LabelBuilder().setLabel("What field(s) do you design in?").setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId("fields").setPlaceholder("Select your field(s)").setMinValues(1).setMaxValues(designerFields.length).setRequired(true).addOptions(designerFields.map(value => ({label:value,value})))),
    upload("Portfolio Files (optional)", false),
  );
}
export function packerModal() {
  return new ModalBuilder().setCustomId(`${prefix}packer-form`).setTitle("Packer Application").addLabelComponents(
    input("packages", "Do you have packages ready to sell?", 1500, true, false, "If so, list them below."),
    new LabelBuilder().setLabel("What field(s) do you package in?").setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId("fields").setPlaceholder("Select your field(s)").setMinValues(1).setMaxValues(packerFields.length).setRequired(true).addOptions(packerFields.map(value => ({label:value,value})))),
    upload("Example of Package Showcase", true),
  );
}
function denialModal(id: string) {
  return new ModalBuilder().setCustomId(`${prefix}deny-form:${id}`).setTitle("Deny Application").addLabelComponents(input("reason", "Reason for denial", 500));
}
export function reviewerAllowed(i: Pick<ButtonInteraction | ModalSubmitInteraction, "member" | "guildId">) {
  if (i.guildId !== config.guildId || !i.member) return false;
  const roles = i.member.roles;
  return config.applications.reviewerRoles.some(id => Array.isArray(roles) ? roles.includes(id) : roles.cache.has(id));
}
export function acceptanceRoles(a: Application): string[] {
  const base = a.kind === "employee" ? config.applications.employeeRoles : a.kind === "designer" ? config.applications.designerRoles : config.applications.packerRoles;
  if (!base.length) return [];
  return [...new Set([...base, ...(a.kind === "employee" ? [] : (a.fields ?? []).flatMap(f => (a.kind === "packer" ? config.applications.packerFieldRoles : config.applications.designerFieldRoles)[f] ?? []))])];
}
function logChannelId(kind: ApplicationKind) {
  return kind === "employee" ? config.channels.employeeApplicationLogs : kind === "designer" ? config.channels.designerApplicationLogs : config.channels.packerApplicationLogs;
}
async function privateLog(client: Client, kind: ApplicationKind) {
  const ch = await client.channels.fetch(logChannelId(kind));
  if (!ch || ch.type !== ChannelType.GuildText || ch.guildId !== config.guildId) throw new Error("Application log channel is unavailable.");
  const everyone = ch.permissionsFor(ch.guild.roles.everyone);
  const bot = ch.guild.members.me;
  if (!everyone || everyone.has(PermissionFlagsBits.ViewChannel) || !bot || !ch.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles])) throw new Error("Application log must be private and allow the bot to send messages and files.");
  return ch;
}
/** Full answers are stored; long/escaped content falls back to a private attachment. */
export function reviewPayload(a: Application) {
  const header = config.assets.applicationBanner;
  const c = head(header).addTextDisplayComponents(text(`# ${titleFor(a.kind)}\n**Applicant:** <@${a.userId}>\n**User ID:** \`${a.userId}\`\n**Application ID:** \`${a.id}\``));
  const answers = a.answers.map(({question, answer}) => `**${safe(question)}**\n\n${safe(answer || "Not provided")}`);
  const files: AttachmentBuilder[] = [];
  if (answers.join("\n").length > (a.status === "denied" ? 2900 : 3450)) {
    c.addSeparatorComponents(separator()).addTextDisplayComponents(text("Full questions and answers are attached below."));
    const name = `application-${a.id}.txt`;
    files.push(new AttachmentBuilder(Buffer.from(a.answers.map(x => `${x.question}\n\n${x.answer}`).join("\n\n---\n\n")), {name}));
    c.addFileComponents(new FileBuilder().setURL(`attachment://${name}`));
  } else for (const answer of answers) c.addSeparatorComponents(separator()).addTextDisplayComponents(text(answer));
  if (a.portfolioMessageId) c.addTextDisplayComponents(text(`[View portfolio files](https://discord.com/channels/${config.guildId}/${a.reviewChannelId ?? logChannelId(a.kind)}/${a.portfolioMessageId})`));
  if (a.status === "submitted") c.addSeparatorComponents(separator()).addActionRowComponents(row(button(`approve:${a.id}`, "Approve", ButtonStyle.Success), button(`deny:${a.id}`, "Decline", ButtonStyle.Danger)));
  else c.addSeparatorComponents(separator()).addTextDisplayComponents(text(`**Status:** ${a.status === "approved" ? "Approved" : "Denied"}\n**Reviewer:** <@${a.reviewer}>${a.reason ? `\n**Reason:** ${safe(a.reason)}` : ""}`));
  const payload = branded(c, header);
  return { ...payload, files: [...payload.files, ...files] };
}
function portfolioPayload(a: Application) {
  const c = head().addTextDisplayComponents(text(`## Portfolio / Showcase\n**Applicant:** <@${a.userId}>\n**Application ID:** \`${a.id}\``));
  const files = a.files ?? [];
  const media = files.filter(f => /^(image|video)\//.test(f.type));
  if (media.length) c.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(media.map(f => new MediaGalleryItemBuilder().setURL(`attachment://${f.name}`))));
  for (const f of files.filter(f => !media.includes(f))) c.addFileComponents(new FileBuilder().setURL(`attachment://${f.name}`));
  // 10 uploads maximum per Discord message; reserve the footer for smaller sets.
  if (files.length < 10) appendFooter(c);
  return { flags: MessageFlags.IsComponentsV2 as const, components: [c], files: [...files.map(f => new AttachmentBuilder(projectPath(f.relativePath), {name:f.name})), ...(files.length < 10 ? [footerFile()] : [])], allowedMentions: noMentions };
}
async function savePortfolio(a: Application, uploads: Attachment[]) {
  if (uploads.length > 10 || uploads.some(f => f.size > 10 * 1024 * 1024) || uploads.reduce((n,f) => n+f.size,0) > 24 * 1024 * 1024) throw new Error("Use at most 10 files, 10 MB each and 24 MB total.");
  const dir = projectPath("data", "application-files", a.id);
  await mkdir(dir, {recursive:true,mode:0o700});
  a.files = [];
  for (const [i,f] of uploads.entries()) {
    const url = new URL(f.url);
    if (url.protocol !== "https:" || !["cdn.discordapp.com","media.discordapp.net"].includes(url.hostname)) throw new Error("Unexpected attachment URL.");
    const name = `${i+1}-${path.basename(f.name).replace(/[^a-zA-Z0-9._-]/g,"_").slice(-100)}`;
    const response = await fetch(url, {signal:AbortSignal.timeout(60000),redirect:"error"});
    if (!response.ok) throw new Error("Portfolio download failed.");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 10 * 1024 * 1024 || bytes.length !== f.size) throw new Error("Portfolio upload size changed.");
    const relativePath = path.join("data", "application-files", a.id, name);
    await writeFile(projectPath(relativePath), bytes, {mode:0o600});
    a.files.push({name,relativePath,type:f.contentType ?? "application/octet-stream"});
  }
}
async function publishReview(client: Client, state: Ledger, a: Application) {
  if (a.status !== "submitted" || a.logMessageId) return;
  const channel = await privateLog(client, a.kind);
  a.reviewChannelId = channel.id;
  if (a.files?.length && !a.portfolioMessageId) {
    a.portfolioMessageId = (await channel.send({ ...portfolioPayload(a), nonce: `p${a.id}`.slice(0,25), enforceNonce: true })).id;
    await save(state);
  }
  a.logMessageId = (await channel.send({ ...reviewPayload(a), nonce: a.id.slice(0,25), enforceNonce: true })).id;
  await save(state);
}
export function decisionPayload(a: Application) {
  if (a.status === "denied") return notice("Application Denied", `We're sorry to inform you that your ${a.kind} application has been denied. You may reapply in 24 hours. We appreciate your interest and hope to see you try again!\n\n**Application Reviewer:** <@${a.reviewer}>\n**Reason for Denial:** ${safe(a.reason ?? "Not provided")}`);
  if (a.kind === "packer") return notice("Congratulations, welcome to the packer team!", `Your packer application has been accepted. We're excited to see what you create and look forward to helping you bring your packages to our community.\n\n- Join our [Roblox Group](${config.links.robloxGroup}) to receive payouts.\n- Submit & Configure packages via <#${config.packages.requestPanelChannel}>.\n- Packagers get paid out 85% per package.\n- You can see your payout amount via \`/payout me\`.\n\n**Accepted fields:** ${a.fields?.join(", ") ?? "Not specified"}`);
  if (a.kind === "designer") return notice("Welcome to the Team", `Congratulations! Your designer application has been accepted. We're pleased to welcome you to Reimagined Designs and look forward to seeing your work.\n\n- Join our [Roblox Group](${config.links.robloxGroup}) to receive payouts.\n- Designers receive a 90% pay rate per order.\n- You can view the amount of Robux you will get paid out via \`/payout me\`.\n\n**Accepted fields:** ${a.fields?.join(", ") ?? "Not specified"}`);
  return notice("Welcome to the Team", "Congratulations, your employee application has been accepted! Welcome to Reimagined Designs. We're excited to have you on our team. Please get familiar with our staff procedures, remain professional, and reach out to management if you have any questions.");
}
async function syncPortfolio(client: Client, state: Ledger, a: Application) {
  if (!a.portfolioPending || a.kind !== "designer" || a.status !== "approved") return;
  const guild = await client.guilds.fetch(config.guildId);
  await ensurePortfolio(client, await guild.members.fetch(a.userId), a.fields ?? []);
  a.portfolioPending = false;
  await save(state);
}
async function syncDecision(client: Client, state: Ledger, a: Application) {
  if (!a.logUpdated && a.logMessageId) {
    const ch = await privateLog(client,a.kind);
    if (ch.id !== a.reviewChannelId) throw new Error("Application review channel changed; reconcile the old log.");
    const message = await ch.messages.fetch(a.logMessageId);
    await message.edit({...reviewPayload(a),attachments:[]});
    a.logUpdated = true;
    await save(state);
  }
  if (!a.notificationSent) {
    const user = await client.users.fetch(a.userId);
    await user.send(decisionPayload(a));
    a.notificationSent = true;
    await save(state);
  }
}
async function nextPrompt(client: Client, state: Ledger, a: Application) {
  const user = await client.users.fetch(a.userId);
  const message = await user.send(employeeQuestionPayload(a));
  a.promptId = message.id;
  await save(state);
}
async function finishAnswer(client: Client, state: Ledger, a: Application, answer: string) {
  const question = employeeQuestions[a.answers.length];
  if (!question) throw new Error("No pending question.");
  a.answers.push({question,answer});
  a.promptId = undefined;
  if (a.answers.length === employeeQuestions.length) a.status = "submitted";
  await save(state);
  if (a.status === "submitted") {
    await publishReview(client,state,a);
    await (await client.users.fetch(a.userId)).send(notice("Application Submitted", "Your employee application has been submitted. Our team will review it and contact you with the result."));
  } else await nextPrompt(client,state,a);
}
export function isApplicationInteraction(i: Interaction) { return (i.isButton() || i.isModalSubmit()) && i.customId.startsWith(prefix); }
const ephemeral = {flags:MessageFlags.Ephemeral as const};
export async function handleApplicationInteraction(i: Interaction) {
  if (!(i.isButton() || i.isModalSubmit())) return;
  const [action,id,index,answer] = i.customId.slice(prefix.length).split(":");
  const dm = !i.inGuild();
  if (dm && !["start","answer","cancel"].includes(action ?? "")) return;
  if (!dm && i.guildId !== config.guildId) return;
  if (!dm && ["start","answer","cancel"].includes(action ?? "")) return;
  if (i.isButton() && (action === "designer" || action === "packer")) {
    const state = await load();
    const blocked = applicationBlock(Object.values(state.applications),i.user.id,action);
    if (blocked) return void await i.reply({...ephemeral,content:blockMessage(blocked)});
    await i.showModal(action === "designer" ? designerModal() : packerModal());
    return;
  }
  if (["approve","deny","deny-form"].includes(action ?? "") && !reviewerAllowed(i)) return void await i.reply({...ephemeral,content:"Only authorized application reviewers may review applications."});
  if (i.isButton() && action === "deny") {
    const a = (await load()).applications[id ?? ""];
    if (!a || a.status !== "submitted" || i.channelId !== a.reviewChannelId || i.message.id !== a.logMessageId) return void await i.reply({...ephemeral,content:"This application is no longer awaiting review."});
    await i.showModal(denialModal(a.id));
    return;
  }
  await i.deferReply(dm ? {} : ephemeral);
  await locked(async () => {
    const state = await load();
    if (i.isButton() && action === "employee") {
      let a = applicationBlock(Object.values(state.applications),i.user.id,"employee");
      if (a && !["offered","answering"].includes(a.status)) return void await i.editReply(blockMessage(a));
      if (!a) { a = newApplication(i.user.id,"employee","offered"); state.applications[a.id] = a; await save(state); }
      try {
        if (a.status === "offered") await i.user.send(employeeStartPayload(a));
        else await nextPrompt(i.client,state,a);
      } catch { return void await i.editReply("I couldn't send you a DM. Enable direct messages and click Employee Application again to resume."); }
      return void await i.editReply("Check your DMs to start or continue your application.");
    }
    if (i.isModalSubmit() && (action === "designer-form" || action === "packer-form")) {
      const kind = action === "designer-form" ? "designer" : "packer";
      const blocked = applicationBlock(Object.values(state.applications),i.user.id,kind);
      if (blocked) return void await i.editReply(blockMessage(blocked));
      await privateLog(i.client,kind);
      const a = newApplication(i.user.id,kind,"submitted");
      if (kind === "designer") {
        const experience = i.fields.getTextInputValue("experience").trim();
        const motivation = i.fields.getTextInputValue("motivation").trim();
        const fields = [...new Set(i.fields.getStringSelectValues("fields"))];
        if (!experience || !motivation || !fields.length || fields.some(f => !(designerFields as readonly string[]).includes(f))) return void await i.editReply("Complete both required questions and select valid fields.");
        a.fields = fields;
        a.answers = [{question:"What is your past experience?",answer:experience},{question:"Why do you want to work for Reimagined Designs?",answer:motivation},{question:"Portfolio Link",answer:i.fields.getTextInputValue("link").trim() || "Not provided"},{question:"What field(s) do you design in?",answer:fields.join(", ")}];
      } else {
        const packages = i.fields.getTextInputValue("packages").trim();
        const fields = [...new Set(i.fields.getStringSelectValues("fields"))];
        if (!packages || !fields.length || fields.some(f => !(packerFields as readonly string[]).includes(f))) return void await i.editReply("Complete both required questions and select valid fields.");
        a.fields = fields;
        a.answers = [{question:"Do you have packages ready to sell? If so, list them below.",answer:packages},{question:"What field(s) do you package in?",answer:fields.join(", ")}];
      }
      const uploads = [...(i.fields.getUploadedFiles("portfolio",false)?.values() ?? [])];
      if (kind === "packer" && !uploads.length) return void await i.editReply("Provide at least one showcase file.");
      if (uploads.length) await savePortfolio(a,uploads);
      state.applications[a.id] = a;
      await save(state);
      try { await publishReview(i.client,state,a); } catch { return void await i.editReply("Your application is saved. Delivery to the review channel will be retried; do not submit it again."); }
      return void await i.editReply("Your application has been submitted for review.");
    }
    const a = state.applications[id ?? ""];
    if (!a) return void await i.editReply("This application no longer exists.");
    if (dm) {
      if (a.userId !== i.user.id || a.kind !== "employee") return void await i.editReply("This application does not belong to you.");
      if (i.isButton() && action === "start" && a.status === "offered") {
        a.status = "answering"; await save(state); await nextPrompt(i.client,state,a); return void await i.editReply("Application started.");
      }
      if (a.status !== "answering" || !i.isButton() || i.message.id !== a.promptId || Number(index) !== a.answers.length) return void await i.editReply("That question is no longer active. Open Careers to resume your current question.");
      if (action === "cancel") { a.status = "cancelled"; a.answers = []; await save(state); return void await i.editReply(notice("Application Cancelled","You can start a new application from Careers whenever you're ready.")); }
      if (action === "answer" && a.answers.length === agreementIndex && (answer === "yes" || answer === "no")) { await finishAnswer(i.client,state,a,answer === "yes" ? "Yes" : "No"); return void await i.editReply("Answer saved."); }
      return void await i.editReply("This action is not available.");
    }
    if (!reviewerAllowed(i) || a.status !== "submitted" || a.reviewChannelId !== i.channelId || !a.logMessageId || (i.isButton() && i.message.id !== a.logMessageId)) return void await i.editReply("This application is not available for review.");
    await privateLog(i.client,a.kind);
    if (i.isButton() && action === "approve") {
      const roles = acceptanceRoles(a);
      if (!roles.length) return void await i.editReply("Configure this application's acceptance roles in config.ts before approving.");
      const guild = await i.client.guilds.fetch(config.guildId);
      const member = await guild.members.fetch(a.userId);
      const bot = await guild.members.fetchMe();
      await guild.roles.fetch();
      if (!bot.permissions.has(PermissionFlagsBits.ManageRoles) || roles.some(roleId => !/^\d{17,20}$/.test(roleId) || roleId === guild.id || !guild.roles.cache.get(roleId)?.editable || guild.roles.cache.get(roleId)?.managed)) return void await i.editReply("Check configured role IDs, Manage Roles, and the bot's role hierarchy. No decision has been recorded.");
      await member.roles.add(roles,`Approved ${a.kind} application ${a.id}`);
      a.status = "approved";
      if (a.kind === "designer") a.portfolioPending = true;
    } else if (i.isModalSubmit() && action === "deny-form") {
      const reason = i.fields.getTextInputValue("reason").trim();
      if (!reason) return void await i.editReply("A reason is required.");
      a.reason = reason; a.status = "denied";
    } else return void await i.editReply("Unknown review action.");
    a.reviewer = i.user.id; a.decidedAt = Date.now(); await save(state);
    let portfolioFailed = false;
    try { await syncPortfolio(i.client,state,a); } catch (error) { portfolioFailed = true; console.warn("Designer portfolio pending:",error); }
    try { await syncDecision(i.client,state,a); }
    catch { return void await i.editReply(`Application ${a.status}. The decision is saved, but updating the log or sending the DM failed; delivery will be retried.${portfolioFailed ? " Portfolio creation is also pending." : ""}`); }
    await i.editReply(`Application ${a.status}. The applicant has been notified.${portfolioFailed ? " Portfolio creation is pending and will be retried; check forum permissions and tags." : ""}`);
  });
}
export async function handleApplicationMessage(message: Message) {
  if (message.author.bot || message.guildId || message.channel.type !== ChannelType.DM) return;
  await locked(async () => {
    const state = await load();
    const a = Object.values(state.applications).find(x => x.userId === message.author.id && x.kind === "employee" && x.status === "answering");
    if (!a) return;
    if (!a.promptId) { await nextPrompt(message.client,state,a); return; }
    if (message.reference?.messageId && message.reference.messageId !== a.promptId) { await message.reply("Reply to the current question, not an earlier application prompt."); return; }
    if (a.answers.length === agreementIndex) { await message.reply("Please select Yes or No using the buttons above."); return; }
    const answer = message.content.trim();
    if (!answer || answer.length > questionLimit) { await message.reply(`Please provide a text answer between 1 and ${questionLimit} characters.`); return; }
    if (a.answers.length === ageIndex && (!/^\d{1,3}$/.test(answer) || Number(answer) < 13 || Number(answer) > 120)) { await message.reply("Enter your age in years. Applicants must be at least 13 years old."); return; }
    await finishAnswer(message.client,state,a,answer);
  });
}
export function startApplicationMaintenance(client: Client) {
  const sweep = () => locked(async () => {
    const state = await load();
    for (const a of Object.values(state.applications)) {
      try {
        if (a.status === "submitted" && !a.logMessageId) await publishReview(client,state,a);
        if (["approved","denied"].includes(a.status) && (!a.logUpdated || !a.notificationSent)) await syncDecision(client,state,a);
      } catch (e) { console.warn(`Application ${a.id}: pending review or notification (${(e as {code?:unknown})?.code ?? "error"})`); }
      try { if (a.portfolioPending) await syncPortfolio(client,state,a); } catch(e) { console.warn(`Application ${a.id}: portfolio pending`,e); }
    }
  });
  const timer = setInterval(() => void sweep().catch(console.error), 5*60_000); timer.unref();
  void sweep().catch(console.error);
}
