/** Persistent, owner-bound transaction reviews and general employee feedback. */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContainerBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  escapeMarkdown,
  type Client,
  type Interaction,
} from "discord.js";
import { config } from "../core/config.js";
import { projectPath } from "../core/state.js";
import {
  artwork,
  artworkFile,
  appendFooter,
  footerFile,
} from "../core/branding.js";
import { loadOrders } from "../commerce/orderStore.js";
import {
  packageReviewTarget,
  packageReviewSales,
} from "../commerce/packages.js";
const prefix = "rd:review:";
const none = { parse: [] as [] };
const txt = (s: string) => new TextDisplayBuilder().setContent(s);
const safe = (s: string) => escapeMarkdown(s).replaceAll("@", "@\u200b");
const sep = () =>
  new SeparatorBuilder()
    .setDivider(true)
    .setSpacing(SeparatorSpacingSize.Large);
const row = (...b: ButtonBuilder[]) =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(b);
const btn = (id: string, label: string) =>
  new ButtonBuilder()
    .setCustomId(prefix + id)
    .setLabel(label)
    .setStyle(ButtonStyle.Secondary);
export type ReviewKind = "order" | "package" | "employee";
export type Review = {
  id: string;
  kind: ReviewKind;
  source: string;
  author: string;
  subject: string;
  service: string;
  packageId?: string;
  rating: number;
  feedback: string;
  createdAt: number;
  messageId?: string;
};
type Ledger = { reviews: Review[]; panelId?: string };
const file = projectPath("data", "reviews.json");
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}
async function load(): Promise<Ledger> {
  try {
    const s = JSON.parse(await readFile(file, "utf8")) as Ledger;
    if (!Array.isArray(s.reviews)) throw Error("Invalid review ledger");
    return s;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { reviews: [] };
    throw e;
  }
}
async function save(s: Ledger) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file + ".tmp", JSON.stringify(s, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(file + ".tmp", file);
}
export function reviewStats(
  reviews: Review[],
  kind: "order" | "package",
  id: string,
) {
  const matches = reviews
    .filter(
      (r) =>
        r.kind === kind && (kind === "order" ? r.subject : r.packageId) === id,
    )
    .sort((a, b) => b.createdAt - a.createdAt);
  return {
    count: matches.length,
    average: matches.length
      ? matches.reduce((sum, r) => sum + r.rating, 0) / matches.length
      : 0,
    recent: matches[0]?.rating,
  };
}
export function reviewDuplicate(
  reviews: Review[],
  r: Pick<Review, "kind" | "source" | "author" | "subject">,
  now = Date.now(),
) {
  return reviews.some(
    (x) =>
      x.kind === r.kind &&
      x.author === r.author &&
      (r.kind === "employee"
        ? x.subject === r.subject && now - x.createdAt < 86400000
        : x.source === r.source),
  );
}
function branded(c: ContainerBuilder) {
  appendFooter(c);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [c],
    files: [artworkFile(config.assets.reviewBanner), footerFile()],
    allowedMentions: none,
  };
}
function head() {
  return new ContainerBuilder()
    .clearAccentColor()
    .addMediaGalleryComponents(artwork(config.assets.reviewBanner))
    .addSeparatorComponents(sep());
}
export function reviewPanel() {
  return branded(
    head()
      .addTextDisplayComponents(
        txt(
          "# Review Dashboard\nLeave a review for an employee outside a specific package or order purchase. Please be honest and respectful.",
        ),
      )
      .addActionRowComponents(
        row(
          btn("employee", "Leave a Review").setEmoji({
            id: "1585905543816417392",
          }),
        ),
      ),
  );
}
const stars = (n: number) => "<:star:1585904962007867484>".repeat(n);
export function reviewPayload(r: Review) {
  const intro =
    r.kind === "order"
      ? `<@${r.subject}> has received a new review from <@${r.author}>.`
      : r.kind === "package"
        ? `<@${r.author}> has left a new review for the **${safe(r.service)}** Package.`
        : `A new review for <@${r.subject}> has been left by <@${r.author}>.`;
  const c = head().addTextDisplayComponents(
    txt(
      `# ${r.kind === "order" ? "Order Review" : r.kind === "package" ? "Package Review" : "Employee Review"}\n${intro}\n\n${r.kind === "package" ? `**Packer:** <@${r.subject}>\n` : r.kind === "employee" ? `**Employee:** <@${r.subject}>\n` : ""}${r.kind === "package" ? "" : `**${r.kind === "order" ? "Product" : "Service"}:** ${safe(r.service)}\n`}**Feedback:** ${safe(r.feedback)}\n**Rating:** ${stars(r.rating)}`,
    ),
  );
  if (r.kind !== "employee")
    c.addActionRowComponents(
      row(
        btn(
          `stats:${r.id}`,
          r.kind === "package" ? "Package Statistics" : "Designer Statistics",
        ),
      ),
    );
  return branded(c);
}
function input(
  id: string,
  label: string,
  max: number,
  short = false,
  value?: string,
) {
  const b = new TextInputBuilder()
    .setCustomId(id)
    .setStyle(short ? TextInputStyle.Short : TextInputStyle.Paragraph)
    .setMaxLength(max)
    .setRequired(true);
  if (value) b.setValue(value.slice(0, max));
  return new LabelBuilder().setLabel(label).setTextInputComponent(b);
}
export function reviewModal(
  kind: ReviewKind,
  id: string,
  target?: { subject: string; service: string },
) {
  const m = new ModalBuilder()
    .setCustomId(`${prefix}form:${kind}:${id}`)
    .setTitle(
      kind === "package"
        ? "Package Review"
        : kind === "order"
          ? "Order Review"
          : "Employee Review",
    );
  if (kind === "employee")
    m.addLabelComponents(
      new LabelBuilder()
        .setLabel("Employee")
        .setUserSelectMenuComponent(
          new UserSelectMenuBuilder()
            .setCustomId("employee")
            .setMinValues(1)
            .setMaxValues(1),
        ),
      input("service", "Service", 150, true),
    );
  else if (target)
    m.addLabelComponents(
      input(
        "subject",
        kind === "package"
          ? "Packer (recorded automatically)"
          : "Designer (recorded automatically)",
        30,
        true,
        target.subject,
      ),
      input(
        "service",
        kind === "package" ? "Package" : "Service",
        150,
        true,
        target.service,
      ),
    );
  m.addLabelComponents(
    new LabelBuilder().setLabel("Rating").setStringSelectMenuComponent(
      new StringSelectMenuBuilder()
        .setCustomId("rating")
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(
          [1, 2, 3, 4, 5].map((n) => ({
            label: `${n} star${n === 1 ? "" : "s"}`,
            value: String(n),
            emoji: { id: "1585904962007867484" },
          })),
        ),
    ),
    input("feedback", "Feedback", 1000),
  );
  return m;
}
async function target(kind: ReviewKind, id: string) {
  if (kind === "package") {
    const p = await packageReviewTarget(id);
    return p
      ? {
          author: p.buyer,
          subject: p.subject,
          service: p.name,
          packageId: p.packageId,
        }
      : undefined;
  }
  if (kind === "order") {
    const o = (await loadOrders()).orders[id];
    if (
      o?.completedAt &&
      o.designer &&
      o.payments.some(
        (p) =>
          p.id === o.paidPaymentId && p.transactionId && p.state === "paid",
      )
    )
      return {
        author: o.owner,
        subject: o.designer,
        service: o.products || o.service,
        packageId: undefined,
      };
  }
  return;
}
async function logChannel(client: Client, id: string) {
  const ch = await client.channels.fetch(id);
  if (!ch || ch.type !== ChannelType.GuildText || ch.guildId !== config.guildId)
    throw Error("Invalid review channel");
  return ch;
}
export async function refreshReviewPanel(client: Client) {
  return locked(async () => {
    const s = await load(),
      ch = await logChannel(client, config.channels.reviewDashboard);
    const existing = s.panelId
      ? await ch.messages.fetch(s.panelId).catch(() => null)
      : null;
    const payload = reviewPanel();
    const message = existing
      ? await existing.edit({ ...payload, attachments: [] })
      : await ch.send(payload);
    s.panelId = message.id;
    await save(s);
  });
}
export function isReviewInteraction(i: Interaction) {
  return (i.isButton() || i.isModalSubmit()) && i.customId.startsWith(prefix);
}
export async function handleReviewInteraction(i: Interaction) {
  if (!i.isButton() && !i.isModalSubmit()) return;
  if (i.guildId && i.guildId !== config.guildId) return;
  const [action, kind, id] = i.customId.slice(prefix.length).split(":");
  const reply = (content: string) =>
    i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: none });
  if (i.isButton()) {
    if (action === "stats") {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const s = await load(),
        r = s.reviews.find((x) => x.id === kind);
      if (!r || r.kind === "employee")
        return void (await i.editReply("Review not found."));
      const key = r.kind === "package" ? r.packageId! : r.subject;
      const stat = reviewStats(s.reviews, r.kind, key);
      const count =
        r.kind === "package"
          ? await packageReviewSales(key)
          : Object.values((await loadOrders()).orders).filter(
              (o) => o.designer === key && o.completedAt,
            ).length;
      return void (await i.editReply({
        content: `**${r.kind === "package" ? "Package" : "Designer"} Statistics**\n**${r.kind === "package" ? "Total Sales" : "Completed Orders"}:** ${count}\n**Average Rating:** ${stat.average.toFixed(2)}/5 (${stat.count} reviews)\n**Recent Rating:** ${stat.recent ? stars(stat.recent) : "None"}`,
        allowedMentions: none,
      }));
    }
    if (action === "employee" && i.guildId === config.guildId)
      return void (await i.showModal(reviewModal("employee", "general")));
    if ((action === "package" || action === "order") && kind) {
      const t = await target(action, kind);
      if (!t || t.author !== i.user.id)
        return void (await reply(
          "Only the customer of this completed purchase can review it.",
        ));
      if (
        reviewDuplicate((await load()).reviews, {
          kind: action,
          source: kind,
          author: i.user.id,
          subject: t.subject,
        })
      )
        return void (await reply("You already reviewed this purchase."));
      return void (await i.showModal(reviewModal(action, kind, t)));
    }
    return;
  }
  if (
    action !== "form" ||
    !id ||
    !["employee", "order", "package"].includes(kind ?? "")
  )
    return;
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  await locked(async () => {
    const k = kind as ReviewKind;
    let t: Awaited<ReturnType<typeof target>>;
    if (k === "employee") {
      if (i.guildId !== config.guildId)
        return void (await i.editReply(
          "Use the review dashboard in the server.",
        ));
      const subject = i.fields.getSelectedUsers("employee")?.first()?.id;
      if (!subject) return void (await i.editReply("Select an employee."));
      const member = await i.guild?.members.fetch(subject);
      const roles = [
        ...config.applications.employeeRoles,
        ...config.applications.designerRoles,
        ...config.applications.packerRoles,
        config.roles.manager,
        config.roles.supervisor,
        config.roles.executivesBoard,
      ];
      if (!member || !roles.some((x) => member.roles.cache.has(x)))
        return void (await i.editReply("Select a current employee."));
      t = {
        author: i.user.id,
        subject,
        service: i.fields.getTextInputValue("service").trim(),
        packageId: undefined,
      };
    } else t = await target(k, id);
    if (!t || t.author !== i.user.id || t.subject === i.user.id)
      return void (await i.editReply(
        "You cannot review this purchase or yourself.",
      ));
    const rating = Number(i.fields.getStringSelectValues("rating")[0]),
      feedback = i.fields.getTextInputValue("feedback").trim();
    if (
      !Number.isInteger(rating) ||
      rating < 1 ||
      rating > 5 ||
      !feedback ||
      feedback.length > 1000 ||
      !t.service
    )
      return void (await i.editReply(
        "Enter valid feedback and a rating from 1 to 5.",
      ));
    const s = await load(),
      r: Review = {
        id: randomBytes(10).toString("hex"),
        kind: k,
        source: id,
        author: i.user.id,
        subject: t.subject,
        service: t.service,
        packageId: t.packageId,
        rating,
        feedback,
        createdAt: Date.now(),
      };
    if (reviewDuplicate(s.reviews, r))
      return void (await i.editReply(
        "You already submitted this review (general employee reviews are limited to one per employee per day).",
      ));
    s.reviews.push(r);
    await save(s);
    try {
      const ch = await logChannel(i.client, config.channels.reviewLogs);
      r.messageId = (
        await ch.send({ ...reviewPayload(r), nonce: r.id, enforceNonce: true })
      ).id;
      await save(s);
      await i.editReply("Thank you! Your review has been posted.");
    } catch (e) {
      console.error("Review saved; publication requires retry", e);
      await i.editReply(
        "Your review is saved. Staff can check the pending publication; do not submit it again.",
      );
    }
  });
}
