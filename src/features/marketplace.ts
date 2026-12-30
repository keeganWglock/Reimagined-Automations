/** Marketplace interactions and scheduler. All monetary state lives in marketplace.json. */
import { randomInt } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContainerBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  ThumbnailBuilder,
  escapeMarkdown,
  type Client,
  type Interaction,
  type TextChannel,
  type ModalSubmitInteraction,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type ChatInputCommandInteraction,
  type MessageMentionOptions,
} from "discord.js";
import { config } from "../core/config.js";
import {
  appendFooter,
  artwork,
  artworkFile,
  footerFile,
} from "../core/branding.js";
import {
  consumeEntitlement,
  estimateSlot,
  finishScheduledSlot,
  giveawayEnd,
  loadMarket,
  marketLock,
  products,
  reserveMarketSlot,
  saveMarket,
  scheduledQueue,
  type Entitlement,
  type MarketState,
  type Ping,
  type Postage,
  type Product,
  type Submission,
} from "../commerce/marketplaceStore.js";
import {
  availableMarketEntitlement,
  marketId,
  prepareMarketPayment,
  reconcileMarketPayment,
  sweepMarketPayments,
  swapMarketPayment,
} from "../commerce/marketplacePayments.js";
import { robloxUsername } from "../commerce/roblox.js";
import { reviewPayload, reviewPanel } from "./reviews.js";
const prefix = "rd:market:",
  none: MessageMentionOptions = { parse: [] };
const txt = (content: string) => new TextDisplayBuilder().setContent(content);
const sep = () =>
  new SeparatorBuilder()
    .setDivider(true)
    .setSpacing(SeparatorSpacingSize.Large);
const safe = (s: string) =>
  escapeMarkdown(s)
    .replaceAll("@", "@\u200b")
    .replaceAll("<", "‹")
    .replaceAll(">", "›");
const row = (...b: ButtonBuilder[]) =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(b);
const button = (
  id: string,
  label: string,
  emoji?: string,
  style = ButtonStyle.Secondary,
) => {
  const b = new ButtonBuilder()
    .setCustomId(prefix + id)
    .setLabel(label)
    .setStyle(style);
  if (emoji) b.setEmoji({ id: emoji });
  return b;
};
const link = (url: string, label: string, emoji?: string) => {
  const b = new ButtonBuilder()
    .setStyle(ButtonStyle.Link)
    .setURL(url)
    .setLabel(label);
  if (emoji) b.setEmoji({ id: emoji });
  return b;
};
const container = () => new ContainerBuilder().clearAccentColor();
const timestamp = (ms: number) => `<t:${Math.floor(ms / 1000)}:F>`;
const head = () =>
  container()
    .addMediaGalleryComponents(artwork(config.assets.marketplaceBanner))
    .addSeparatorComponents(sep());
function branded(c: ContainerBuilder) {
  appendFooter(c);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [c],
    files: [artworkFile(config.assets.marketplaceBanner), footerFile()],
    allowedMentions: none,
  };
}
function plain(c: ContainerBuilder) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [c],
    allowedMentions: none,
  };
}
function notice(title: string, body: string, buttons: ButtonBuilder[] = []) {
  const c = container().addTextDisplayComponents(txt(`# ${title}\n${body}`));
  if (buttons.length)
    c.addSeparatorComponents(sep()).addActionRowComponents(row(...buttons));
  return plain(c);
}
const dashboard = () =>
  link(
    `https://discord.com/channels/${config.guildId}/${config.channels.dashboard}`,
    "No (Contact Support)",
  );
const productKeys = Object.keys(products) as Product[];
function product(value: string | undefined): value is Product {
  return !!value && productKeys.includes(value as Product);
}
const groups = {
  ads: {
    title: "Advertisements",
    description:
      "Below is the information needed when purchasing a paid advertisement.",
    items: ["none", "here", "everyone"],
  },
  giveaways: {
    title: "Sponsored Giveaways",
    description:
      "Promote your server with a giveaway. Reimagined Designs does not fund the prize.",
    items: ["giveaway"],
  },
  channels: {
    title: "Paid Channel",
    description:
      "Your own channel for 30 days, with an everyone-ping advertisement and no queue. A sponsored giveaway can be added to your channel.",
    items: ["channel"],
  },
  membership: {
    title: "Reimagined+",
    description:
      "15% off orders (not packages), GIF and image permissions, and access to <#1587401044508549172>. Membership never expires.",
    items: ["plus"],
  },
  postage: {
    title: "Instant Postage & Priority Postage",
    description:
      "Instant postage posts immediately. Priority postage moves ahead of standard purchases, behind earlier priority entries. Both are add-ons, not advertisements or giveaways.",
    items: ["priority", "instant"],
  },
} satisfies Record<
  string,
  { title: string; description: string; items: Product[] }
>;
const details: Record<Product, string> = {
  none: "Without a ping — the cheapest option.",
  here: "Pings online members.",
  everyone: "Pings everyone in the server.",
  giveaway: "Promote your server with a prize.",
  channel: "Your own channel for 30 days.",
  plus: "Permanent membership with exclusive benefits.",
  priority: "Move ahead of standard entries.",
  instant: "Publish immediately after submission.",
};
export function marketplacePanel() {
  const c = head().addTextDisplayComponents(
    txt(
      "# Marketplace\nPurchase paid advertisements, sponsored giveaways, paid channels (30 days), and Reimagined+. Instant and priority postage are available. Standard queue slots are two days apart. **All purchases are final, subject to applicable rules.**",
    ),
  );
  const sections = [
    [
      "ads",
      "Advertisements — Cheap advertising for your server!",
      "1558553476903084152",
    ],
    [
      "giveaways",
      "Sponsored Giveaways — Host a giveaway for your server!",
      "1585905701421719624",
    ],
    [
      "channels",
      "Paid Channel — Your server’s own channel",
      "1585905039279530034",
    ],
    [
      "membership",
      "Reimagined+ — 15% off orders and other perks!",
      "1585905386349666384",
    ],
    [
      "postage",
      "Instant Postage & Priority Postage — Skip the queue!",
      "1585905209056559287",
    ],
  ];
  for (const [key, body, emoji] of sections)
    c.addSeparatorComponents(sep()).addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(txt(`**${body}**`))
        .setButtonAccessory(button(`category:${key}`, "Purchase", emoji)),
    );
  c.addSeparatorComponents(sep()).addActionRowComponents(
    row(
      button("claim", "Claim", "1585905111979532299", ButtonStyle.Success),
      button("queue", "View Queue", "1585905013853782046"),
    ),
  );
  return branded(c);
}
export function categoryPayload(key: keyof typeof groups) {
  const g = groups[key];
  const c = head().addTextDisplayComponents(
    txt(`# ${g.title}\n${g.description}`),
  );
  for (const item of g.items)
    c.addSeparatorComponents(sep()).addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          txt(
            `**${products[item].name}** — ${details[item]} **${products[item].price}R$**`,
          ),
        )
        .setButtonAccessory(
          button(`buy:${item}`, "Purchase", "1558553476903084152"),
        ),
    );
  return branded(c);
}
export function paymentPreview(
  product: Product,
  url: string,
  expires: number,
  checkoutId?: string,
) {
  return notice(
    "Payment Required",
    `**Product:** ${products[product].name}\n**Price (including tax):** ${products[product].price} R$\n**Expires:** ${timestamp(expires)}\nPurchase the assigned shirt using your verified Roblox account, then select Claim.`,
    [
      link(url, "Purchase Shirt"),
      button("claim", "Claim", undefined, ButtonStyle.Success),
      ...(checkoutId
        ? [button(`swap-confirm:${checkoutId}`, "Already Owned? Swap Item")]
        : []),
    ],
  );
}
function top(c: ContainerBuilder, title: string, icon?: string) {
  if (icon)
    c.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(txt(title))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(icon)),
    );
  else c.addTextDisplayComponents(txt(title));
  return c;
}
function actualPing(p: Ping | undefined) {
  return p === "everyone" ? "@everyone" : p === "here" ? "@here" : "";
}
export function advertisementPayload(job: Submission) {
  const ping = actualPing(
    job.ping ??
      (job.product === "channel" ? "everyone" : (job.product as Ping)),
  );
  const c = top(
    container(),
    `# ${safe(job.name)}${ping ? "\n" + ping : ""}`,
    job.icon,
  )
    .addSeparatorComponents(sep())
    .addTextDisplayComponents(txt(safe(job.description ?? "")))
    .addSeparatorComponents(sep())
    .addActionRowComponents(
      row(link(job.invite, "Join Server", "1585905479174066206")),
    )
    .addTextDisplayComponents(
      txt(
        `-# Want something like this? Check out <#${config.channels.marketplace}>`,
      ),
    );
  return {
    ...plain(c),
    allowedMentions: ping ? { parse: ["everyone" as const] } : none,
  };
}
export function giveawayPayload(job: Submission, preview = false) {
  const ping = job.ended ? "" : actualPing(job.ping ?? "everyone");
  const c = top(
    container(),
    `# <:gift:1585905701421719624> ${safe(job.prize ?? "Giveaway")}${ping ? "\n" + ping : ""}`,
    job.icon,
  )
    .addSeparatorComponents(sep())
    .addTextDisplayComponents(
      txt(
        `- You must be in both Reimagined Designs and **${safe(job.name)}** before the giveaway ends. The sponsor funds the prize; Reimagined Designs is not responsible for prize fulfillment.\n- Sponsor-server membership is verified manually.`,
      ),
    )
    .addSeparatorComponents(sep())
    .addTextDisplayComponents(
      txt(
        `**Server:** [${safe(job.name)}](${job.invite})\n**Winner(s):** ${job.ended ? (job.winner ? `<@${job.winner}>` : "No eligible entries") : "Pending"}\n**Entries:** ${job.entries.length}\n**${job.ended ? "Ended" : "Ends"}:** ${timestamp(job.endsAt ?? Date.now())}`,
      ),
    )
    .addActionRowComponents(
      row(
        button(
          `enter:${job.id}`,
          job.ended ? "Giveaway Ended" : "Join Giveaway",
          "1585904876679077958",
        ).setDisabled(!!job.ended || preview),
        button(
          `entries:${job.id}`,
          String(job.entries.length),
          "1558554169864888394",
        ).setDisabled(true),
        link(job.invite, "Join Server", "1585905479174066206"),
      ),
    );
  return {
    ...plain(c),
    allowedMentions: ping && !preview ? { parse: ["everyone" as const] } : none,
  };
}
export function queuePayload(s: MarketState, page = 0) {
  const q = scheduledQueue(s),
    max = Math.max(0, Math.ceil(q.length / 10) - 1);
  page = Math.min(max, Math.max(0, page));
  const body = q
    .slice(page * 10, page * 10 + 10)
    .map(
      ({ job, at }, i) =>
        `**#${page * 10 + i + 1}** ${job.postage === "priority" ? "Priority | " : ""}${products[job.product].name} | <@${job.owner}> (\`${job.owner}\`) | ${timestamp(at)}`,
    )
    .join("\n\n");
  const c = container()
    .addTextDisplayComponents(
      txt(
        `# Advertisement Queue\n${body || "The queue is empty."}\n\n-# Page ${page + 1} of ${max + 1} • All scheduled slots are 6 PM Eastern.`,
      ),
    )
    .addSeparatorComponents(sep());
  if (max)
    c.addActionRowComponents(
      row(
        button(`queue:${page - 1}`, "Previous").setDisabled(page === 0),
        button(`queue:${page + 1}`, "Next").setDisabled(page === max),
      ),
    );
  c.addActionRowComponents(row(button("calculator", "Queue Calculator")));
  return plain(c);
}
const calculator = () =>
  notice("Queue Calculator", "Which option do you plan on purchasing?", [
    button("estimate:instant", "Instant Postage"),
    button("estimate:priority", "Priority Postage"),
    button("estimate:standard", "Regular Ad / Giveaway"),
  ]);
function selection(
  id: string,
  label: string,
  options: { label: string; value: string; description?: string }[],
) {
  return new LabelBuilder()
    .setLabel(label)
    .setStringSelectMenuComponent(
      new StringSelectMenuBuilder()
        .setCustomId(id)
        .setRequired(true)
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(options),
    );
}
function input(id: string, label: string, max: number, paragraph = false) {
  return new LabelBuilder().setLabel(label).setTextInputComponent(
    new TextInputBuilder()
      .setCustomId(id)
      .setMaxLength(max)
      .setRequired(true)
      .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short),
  );
}
const pingChoices = [
  { label: "No Ping", value: "none" },
  { label: "Here Ping", value: "here" },
  { label: "Everyone Ping", value: "everyone" },
];
export function submissionModal(
  kind: Product,
  id: string,
  manual = false,
  extra = false,
) {
  const m = new ModalBuilder()
    .setCustomId(`${prefix}form:${kind}:${id}`)
    .setTitle(
      kind === "channel"
        ? "Paid Channel"
        : kind === "giveaway"
          ? "Sponsored Giveaway"
          : "Advertisement",
    );
  if (kind === "giveaway")
    return m.addLabelComponents(
      input("name", "Server Name", 80),
      input("invite", "Discord Invite Link", 150),
      input("prize", "Giveaway Prize", 150),
      input("duration", "Duration (1d, 1w, 1m, etc.)", 10),
      selection("ack", "Sponsor funds the giveaway. Acknowledge?", [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ]),
    );
  if (kind === "channel")
    m.addLabelComponents(input("channel", "Channel Name", 80));
  m.addLabelComponents(
    input("name", "Server Name", 80),
    input("description", "Description", 1500, true),
    input("invite", "Discord Invite Link", 150),
  );
  if (manual) m.addLabelComponents(selection("ping", "Ping", pingChoices));
  else if (kind === "channel" && extra)
    m.addLabelComponents(
      selection("extra", "Include your verified sponsored giveaway?", [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ]),
    );
  return m;
}
function extraModal(id: string) {
  return new ModalBuilder()
    .setCustomId(`${prefix}extra:${id}`)
    .setTitle("Paid Channel Giveaway")
    .addLabelComponents(
      input("prize", "Giveaway Prize", 150),
      input("duration", "Duration (1d, 1w, 1m, etc.)", 10),
      selection("ack", "Sponsor funds the giveaway. Acknowledge?", [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ]),
    );
}
async function inviteInfo(client: Client, raw: string) {
  const m =
    /^(?:https?:\/\/)?(?:discord\.gg\/|(?:www\.)?discord(?:app)?\.com\/invite\/)([A-Za-z0-9-]{2,100})\/?$/i.exec(
      raw.trim(),
    );
  if (!m) throw Error("Enter a valid Discord server invite link.");
  const inv = await client.fetchInvite(m[1]!);
  if (!inv.guild) throw Error("That invite does not lead to a server.");
  return {
    invite: `https://discord.gg/${m[1]}`,
    icon: inv.guild.iconURL({ size: 128 }) ?? undefined,
  };
}
function executive(i: Interaction) {
  const roles = i.member?.roles;
  return (
    i.guildId === config.guildId &&
    !!roles &&
    (Array.isArray(roles)
      ? roles.includes(config.roles.executivesBoard)
      : roles.cache.has(config.roles.executivesBoard))
  );
}
async function textChannel(client: Client, id: string): Promise<TextChannel> {
  const c = await client.channels.fetch(id);
  if (!c || c.type !== ChannelType.GuildText || c.guildId !== config.guildId)
    throw Error("Configured marketplace text channel is unavailable.");
  return c;
}
async function verifyCompanions(owner: string, kind: Product) {
  const kinds: Product[] =
    kind === "channel"
      ? ["giveaway"]
      : ["none", "here", "everyone", "giveaway"].includes(kind)
        ? ["priority", "instant"]
        : [];
  if (!kinds.length) return;
  const s = await loadMarket();
  for (const p of (s.checkouts ?? []).filter(
    (p) =>
      p.owner === owner &&
      kinds.includes(p.product) &&
      p.status !== "paid" &&
      p.status !== "released",
  ))
    await reconcileMarketPayment(owner, p.id);
}
function getPostage(s: MarketState, owner: string) {
  const e =
    availableMarketEntitlement(s, owner, "instant") ??
    availableMarketEntitlement(s, owner, "priority");
  return { postage: (e?.product ?? "standard") as Postage, postageId: e?.id };
}
function newJob(
  owner: string,
  product: Submission["product"],
  data: Pick<Submission, "name" | "invite" | "icon">,
  postage: Postage = "standard",
): Submission {
  return {
    id: marketId(),
    owner,
    product,
    ...data,
    postage,
    createdAt: Date.now(),
    entries: [],
    state: "queued",
  };
}
function confirmPayload(e: Entitlement, s: MarketState) {
  const postage = getPostage(s, e.owner);
  const note =
    ["none", "here", "everyone", "giveaway"].includes(e.product) &&
    postage.postage !== "standard"
      ? `\nYour available **${postage.postage} postage** will be applied automatically when you submit.`
      : "";
  return notice(
    "Confirm Purchase",
    `Did you buy **${products[e.product].name}**?${note}`,
    [button(`yes:${e.id}`, "Yes", undefined, ButtonStyle.Success), dashboard()],
  );
}
function claimList(s: MarketState, owner: string, page = 0) {
  const entries = [
    ...(s.checkouts ?? [])
      .filter(
        (p) =>
          p.owner === owner && p.status !== "paid" && p.status !== "released",
      )
      .map((p) => ({
        label: products[p.product].name,
        value: `payment:${p.id}`,
        description:
          p.status === "retired"
            ? "Expired — verify previous payment"
            : "Verify your Roblox purchase",
      })),
    ...s.entitlements
      .filter((e) => e.owner === owner && !e.usedBy)
      .map((e) => ({
        label: products[e.product].name,
        value: `entitlement:${e.id}`,
        description: "Verified — ready to claim",
      })),
  ];
  const pages = Math.max(1, Math.ceil(entries.length / 20));
  page = Math.max(0, Math.min(pages - 1, page));
  const c = container().addTextDisplayComponents(
    txt(
      `# Claim a Purchase\n${entries.length ? "Choose the purchase you want to verify or claim." : "No outstanding marketplace purchases were found."}`,
    ),
  );
  if (entries.length)
    c.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(prefix + "select")
          .setPlaceholder("Choose your purchase")
          .addOptions(entries.slice(page * 20, page * 20 + 20)),
      ),
    );
  if (pages > 1)
    c.addActionRowComponents(
      row(
        button(`claim:${page - 1}`, "Previous").setDisabled(page === 0),
        button(`claim:${page + 1}`, "Next").setDisabled(page === pages - 1),
      ),
    );
  return plain(c);
}
const privateFlags = MessageFlags.Ephemeral | MessageFlags.IsComponentsV2;
type MarketInteraction =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | ModalSubmitInteraction
  | ChatInputCommandInteraction;
async function reply(
  i: MarketInteraction,
  payload: ReturnType<typeof plain> | ReturnType<typeof branded>,
) {
  if (i.deferred || i.replied) await i.editReply(payload);
  else await i.reply({ ...payload, flags: privateFlags });
}
async function defer(i: MarketInteraction) {
  if (!i.deferred && !i.replied)
    await i.deferReply({ flags: MessageFlags.Ephemeral });
}
async function sendLog(client: Client, s: MarketState) {
  const pending = (s.checkouts ?? []).filter(
    (p) => p.transactionId && !p.logMessageId,
  );
  if (!pending.length) return;
  const ch = await textChannel(client, config.channels.marketplaceLogs);
  for (const p of pending.slice(0, 10)) {
    const name = await robloxUsername(p.robloxId).catch(() => undefined);
    const msg = await ch.send({
      ...plain(
        container().addTextDisplayComponents(
          txt(
            `# Marketplace Purchase\n**Buyer:** [${safe(name ?? "Roblox User")}](https://www.roblox.com/users/${p.robloxId}/profile) (\`${p.robloxId}\`)\n**Discord:** <@${p.owner}>\n**Product:** ${products[p.product].name}\n**Amount paid:** ${p.amount} R$\n-# Transaction: ${safe(p.transactionId!)}`,
          ),
        ),
      ),
      nonce: p.id,
      enforceNonce: true,
    });
    p.logMessageId = msg.id;
    await saveMarket(s);
  }
}
export async function refreshMarketplacePanel(client: Client) {
  await marketLock(async () => {
    const s = await loadMarket(),
      ch = await textChannel(client, config.channels.marketplace);
    const old = s.panelId
      ? await ch.messages.fetch(s.panelId).catch(() => null)
      : null;
    const p = marketplacePanel(),
      m = old ? await old.edit({ ...p, attachments: [] }) : await ch.send(p);
    s.panelId = m.id;
    await saveMarket(s);
  });
}
function adCommand(name: string, sub: string) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription("Executive advertisement tools.")
    .addSubcommand((x) =>
      x.setName(sub).setDescription("Post an advertisement in this channel."),
    );
}
export const marketplaceCommands = [
  adCommand("ad", "post"),
  adCommand("advertisement", "create"),
  new SlashCommandBuilder()
    .setName("giveaway")
    .setDescription("Executive giveaway tools.")
    .addSubcommand((x) =>
      x.setName("create").setDescription("Host a giveaway in this channel."),
    ),
  new SlashCommandBuilder()
    .setName("marketplace")
    .setDescription("Marketplace management.")
    .addSubcommand((x) =>
      x
        .setName("preview")
        .setDescription(
          "Preview marketplace and review embeds without purchases.",
        )
        .addStringOption((o) =>
          o
            .setName("type")
            .setDescription("Choose a preview")
            .setRequired(true)
            .addChoices(
              [
                "panel",
                "ads",
                "giveaways",
                "channels",
                "membership",
                "postage",
                "advertisement",
                "giveaway",
                "paid-channel",
                "queue",
                "calculator",
                "payment",
                "claim",
                "order-review",
                "package-review",
                "review-dashboard",
              ].map((v) => ({ name: v, value: v })),
            ),
        ),
    ),
].map((c) => c.toJSON());
export function isMarketInteraction(i: Interaction) {
  return i.isChatInputCommand()
    ? ["ad", "advertisement", "giveaway", "marketplace"].includes(i.commandName)
    : (i.isButton() || i.isStringSelectMenu() || i.isModalSubmit()) &&
        i.customId.startsWith(prefix);
}
const sample = (): Submission => ({
  id: "preview",
  owner: "123456789012345678",
  product: "everyone",
  postage: "priority",
  createdAt: Date.now(),
  name: "Example Community",
  invite: "https://discord.gg/example",
  description: "Discover our community, meet new people, and join the fun!",
  prize: "500 R$",
  duration: "1w",
  endsAt: Date.now() + 604800000,
  entries: [],
  state: "queued",
});
function disabledPreview(
  p: ReturnType<typeof plain> | ReturnType<typeof branded>,
) {
  for (const c of p.components) {
    for (const component of c.components) {
      if (component instanceof ActionRowBuilder)
        for (const b of component.components)
          if (b instanceof ButtonBuilder) b.setDisabled(true);
      if (
        component instanceof SectionBuilder &&
        component.accessory instanceof ButtonBuilder
      )
        component.accessory.setDisabled(true);
    }
  }
  return { ...p, allowedMentions: none };
}
export function marketplaceEmbedPreview(type: string) {
  const job = sample();
  if (Object.hasOwn(groups, type))
    return disabledPreview(categoryPayload(type as keyof typeof groups));
  if (type === "calculator") return disabledPreview(calculator());
  if (type === "claim")
    return disabledPreview(
      confirmPayload(
        {
          id: "preview",
          owner: job.owner,
          product: "everyone",
          reference: "preview",
          issuedBy: "preview",
          issuedAt: Date.now(),
        },
        { version: 1, entitlements: [], submissions: [] },
      ),
    );
  if (type === "paid-channel")
    return disabledPreview(
      advertisementPayload({ ...job, product: "channel" }),
    );
  if (type === "panel") return disabledPreview(marketplacePanel());
  if (type === "advertisement")
    return disabledPreview(advertisementPayload(job));
  if (type === "giveaway")
    return disabledPreview(
      giveawayPayload({ ...job, product: "giveaway" }, true),
    );
  if (type === "queue")
    return disabledPreview(
      queuePayload({
        version: 1,
        entitlements: [],
        submissions: [
          job,
          { ...job, id: "preview2", postage: "standard", product: "giveaway" },
        ],
      }),
    );
  if (type === "payment")
    return disabledPreview(
      paymentPreview(
        "everyone",
        "https://www.roblox.com/catalog",
        Date.now() + 3600000,
      ),
    );
  if (type === "review-dashboard") return disabledPreview(reviewPanel());
  return disabledPreview(
    reviewPayload({
      id: "preview",
      kind: type === "package-review" ? "package" : "order",
      author: job.owner,
      subject: "123456789012345679",
      source: "preview",
      service: "Example Design",
      rating: 5,
      feedback: "Great communication and excellent work!",
      createdAt: Date.now(),
    }),
  );
}
export async function handleMarketInteraction(i: Interaction) {
  if (!isMarketInteraction(i) || i.guildId !== config.guildId) return;
  if (
    !i.isButton() &&
    !i.isStringSelectMenu() &&
    !i.isModalSubmit() &&
    !i.isChatInputCommand()
  )
    return;
  try {
    if (i.isChatInputCommand()) {
      if (!executive(i))
        return await i.reply({
          content: "Executive Board only.",
          flags: MessageFlags.Ephemeral,
        });
      if (i.commandName === "marketplace")
        return await reply(
          i,
          marketplaceEmbedPreview(i.options.getString("type", true)),
        );
      return await i.showModal(
        submissionModal(
          i.commandName === "giveaway" ? "giveaway" : "none",
          `manual-${i.channelId}`,
          true,
        ),
      );
    }
    const [action, key, extra] = i.customId.slice(prefix.length).split(":");
    if (i.isStringSelectMenu()) {
      if (action === "select") {
        await defer(i);
        const [kind, id] = i.values[0]!.split(":");
        if (kind === "payment" && id) {
          const r = await reconcileMarketPayment(i.user.id, id);
          if (!r.paid)
            return await reply(
              i,
              notice(
                "Payment Not Found",
                "Roblox has not reported a matching transaction yet. Wait a few minutes and try Claim again. Do not purchase twice.",
              ),
            );
        }
        const initial = await loadMarket(),
          e = initial.entitlements.find(
            (x) => x.id === id && x.owner === i.user.id && !x.usedBy,
          );
        if (!e) throw Error("Purchase is no longer available.");
        await verifyCompanions(i.user.id, e.product);
        return await reply(i, confirmPayload(e, await loadMarket()));
      }
      if (action === "upgrade" && key) {
        await defer(i);
        await marketLock(async () => {
          const s = await loadMarket(),
            e = s.entitlements.find(
              (x) => x.id === key && x.owner === i.user.id && !x.usedBy,
            ),
            job = s.submissions.find(
              (x) =>
                x.id === i.values[0] &&
                x.owner === i.user.id &&
                x.state === "queued" &&
                x.product !== "channel" &&
                !x.targetChannel,
            );
          if (
            !e ||
            !job ||
            !["priority", "instant"].includes(e.product) ||
            job.postage === "instant" ||
            (job.postage === "priority" && e.product === "priority")
          )
            throw Error("This upgrade is no longer available.");
          job.postage = e.product as Postage;
          job.createdAt = Date.now();
          e.usedBy = job.id;
          reserveMarketSlot(s);
          await saveMarket(s);
        });
        await reply(
          i,
          notice("Postage Applied", "Your queue entry was updated."),
        );
        void marketTick(i.client);
        return;
      }
      return;
    }
    if (i.isButton()) {
      if (action === "category" && key && Object.hasOwn(groups, key))
        return await reply(i, categoryPayload(key as keyof typeof groups));
      if (action === "buy" && product(key)) {
        await defer(i);
        await textChannel(i.client, config.channels.marketplaceLogs);
        if (
          key === "plus" &&
          (await i.guild!.members.fetch(i.user.id)).roles.cache.has(
            config.marketplace.membershipRole,
          )
        )
          throw Error("You already have Reimagined+.");
        const s = await loadMarket();
        const e = availableMarketEntitlement(s, i.user.id, key);
        if (e) {
          await verifyCompanions(i.user.id, e.product);
          return await reply(i, confirmPayload(e, await loadMarket()));
        }
        const p = await prepareMarketPayment(i.user.id, key);
        return await reply(
          i,
          paymentPreview(p.product, p.url, p.expiresAt, p.id),
        );
      }
      if (action === "swap-confirm" && key) {
        const s = await loadMarket();
        if (
          !s.checkouts?.some(
            (p) =>
              p.id === key &&
              p.owner === i.user.id &&
              ["preparing", "awaiting"].includes(p.status),
          )
        )
          throw Error("Checkout not available.");
        return await reply(
          i,
          notice(
            "Swap Payment Shirt",
            "Only swap if you already own this shirt and have NOT purchased it for this checkout. Your old payment remains recoverable.",
            [
              button(`swap:${key}`, "I Have Not Paid — Swap"),
              button("claim", "Check My Payment"),
            ],
          ),
        );
      }
      if (action === "swap" && key) {
        await defer(i);
        const r = await swapMarketPayment(i.user.id, key);
        if (r.paid)
          return await reply(
            i,
            notice(
              "Payment Found",
              "Your purchase has been verified. Use Claim to redeem it.",
              [button("claim", "Claim")],
            ),
          );
        return await reply(
          i,
          paymentPreview(r.p.product, r.p.url, r.p.expiresAt, r.p.id),
        );
      }
      if (action === "claim")
        return await reply(
          i,
          claimList(await loadMarket(), i.user.id, Number(key) || 0),
        );
      if (action === "queue")
        return await reply(
          i,
          queuePayload(await loadMarket(), Number(key) || 0),
        );
      if (action === "calculator") return await reply(i, calculator());
      if (
        action === "estimate" &&
        ["standard", "priority", "instant"].includes(key ?? "")
      ) {
        const e = estimateSlot(await loadMarket(), key as Postage);
        return await reply(
          i,
          notice(
            "Estimated Posting",
            e.position
              ? `**Queue position:** #${e.position}\n**Estimated posting:** ${timestamp(e.at)}\n-# The schedule may change as priority purchases arrive.`
              : "Once verified and submitted, your advertisement or giveaway will be posted immediately.",
          ),
        );
      }
      if (action === "yes" && key) {
        const s = await loadMarket(),
          e = s.entitlements.find(
            (x) => x.id === key && x.owner === i.user.id && !x.usedBy,
          );
        if (!e) throw Error("This purchase has already been claimed.");
        if (e.product === "plus") {
          await defer(i);
          await marketLock(async () => {
            const st = await loadMarket(),
              current = st.entitlements.find(
                (x) => x.id === key && x.owner === i.user.id && !x.usedBy,
              );
            if (!current) throw Error("Already claimed.");
            await (
              await i.guild!.members.fetch(i.user.id)
            ).roles.add(
              config.marketplace.membershipRole,
              "Verified marketplace membership",
            );
            current.usedBy = "membership";
            await saveMarket(st);
          });
          return await reply(
            i,
            notice(
              "Reimagined+",
              "Your permanent membership role has been assigned.",
            ),
          );
        }
        if (e.product === "instant" || e.product === "priority") {
          const jobs = scheduledQueue(s)
            .filter(
              (x) =>
                x.job.owner === i.user.id &&
                (x.job.postage === "standard" ||
                  (e.product === "instant" && x.job.postage === "priority")),
            )
            .map((x) => x.job);
          if (!jobs.length)
            return await reply(
              i,
              notice(
                "Postage Available",
                "Your verified postage is saved. Claim your advertisement or sponsored giveaway when ready; it will be applied automatically.",
              ),
            );
          return await reply(
            i,
            plain(
              container()
                .addTextDisplayComponents(
                  txt(
                    "# Apply Postage\nChoose the queued purchase to upgrade.",
                  ),
                )
                .addActionRowComponents(
                  new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
                    new StringSelectMenuBuilder()
                      .setCustomId(prefix + `upgrade:${e.id}`)
                      .addOptions(
                        jobs.slice(0, 25).map((j) => ({
                          label: j.name.slice(0, 100),
                          value: j.id,
                          description: products[j.product].name,
                        })),
                      ),
                  ),
                ),
            ),
          );
        }
        const draft = s.submissions.find(
          (j) => j.owner === i.user.id && j.id === e.id && j.state === "draft",
        );
        if (draft)
          return await reply(
            i,
            notice(
              "Resume Paid Channel",
              "Finish your giveaway details or create your paid channel without the giveaway.",
              [
                button(`channel-extra:${draft.id}`, "Enter Giveaway Details"),
                button(`channel-skip:${draft.id}`, "Continue Without Giveaway"),
              ],
            ),
          );
        return await i.showModal(
          submissionModal(
            e.product,
            e.id,
            false,
            !!availableMarketEntitlement(s, i.user.id, "giveaway"),
          ),
        );
      }
      if (action === "channel-skip" && key) {
        await defer(i);
        await marketLock(async () => {
          const s = await loadMarket(),
            j = s.submissions.find(
              (j) =>
                j.id === key && j.owner === i.user.id && j.state === "draft",
            ),
            e = s.entitlements.find(
              (x) =>
                x.id === key &&
                x.owner === i.user.id &&
                x.product === "channel" &&
                !x.usedBy,
            );
          if (!j || !e) throw Error("Draft unavailable.");
          e.usedBy = j.id;
          j.state = "queued";
          await saveMarket(s);
        });
        await reply(
          i,
          notice(
            "Paid Channel Submitted",
            "Your channel will be created shortly. Your unused giveaway purchase remains available.",
          ),
        );
        void marketTick(i.client);
        return;
      }
      if (action === "channel-extra" && key) {
        const s = await loadMarket();
        if (
          !s.submissions.some(
            (j) => j.id === key && j.owner === i.user.id && j.state === "draft",
          )
        )
          throw Error("Draft unavailable.");
        return await i.showModal(extraModal(key));
      }
      if (action === "enter" && key) {
        await defer(i);
        let messageId: string | undefined;
        await marketLock(async () => {
          const s = await loadMarket(),
            j = s.submissions.find(
              (x) =>
                x.id === key &&
                x.product === "giveaway" &&
                x.state === "posted",
            );
          if (!j || j.ended || !j.endsAt || j.endsAt <= Date.now())
            throw Error("This giveaway has ended.");
          if (j.entries.includes(i.user.id))
            throw Error("You have already entered.");
          j.entries.push(i.user.id);
          j.entriesDirty = true;
          await saveMarket(s);
          messageId = j.messageId;
        });
        await reply(
          i,
          notice(
            "Giveaway Entry",
            "You have entered. The sponsor will verify membership before awarding a prize.",
          ),
        );
        if (messageId) void marketTick(i.client);
        return;
      }
      return;
    }
    if (!i.isModalSubmit()) return;
    await defer(i);
    if (action === "extra" && key) {
      if (i.fields.getStringSelectValues("ack")[0] !== "yes")
        throw Error("You must acknowledge that you fund the giveaway.");
      const duration = i.fields.getTextInputValue("duration").trim();
      if (
        giveawayEnd(Date.now(), duration) >
        Date.now() + config.marketplace.paidChannelDays * 86400000
      )
        throw Error(
          "A paid-channel giveaway cannot exceed the channel’s 30-day duration.",
        );
      await marketLock(async () => {
        const s = await loadMarket(),
          j = s.submissions.find(
            (x) => x.id === key && x.owner === i.user.id && x.state === "draft",
          );
        if (!j) throw Error("Draft unavailable.");
        const main = s.entitlements.find(
            (x) => x.id === j.id && x.owner === i.user.id && !x.usedBy,
          ),
          e = availableMarketEntitlement(s, i.user.id, "giveaway");
        if (!main || !e)
          throw Error("Verified channel or giveaway purchase is missing.");
        const child = newJob(
          i.user.id,
          "giveaway",
          { name: j.name, invite: j.invite, icon: j.icon },
          "instant",
        );
        child.prize = i.fields.getTextInputValue("prize").trim();
        if (!child.prize) throw Error("Enter a prize.");
        child.duration = duration;
        child.parentId = j.id;
        child.ping = "everyone";
        main.usedBy = j.id;
        e.usedBy = child.id;
        j.state = "queued";
        j.giveawayId = child.id;
        s.submissions.push(child);
        await saveMarket(s);
      });
      await reply(
        i,
        notice(
          "Paid Channel Submitted",
          "Your channel and sponsored giveaway will be created together.",
        ),
      );
      void marketTick(i.client);
      return;
    }
    if (
      action !== "form" ||
      !product(key) ||
      !extra ||
      ["instant", "priority", "plus"].includes(key)
    )
      return;
    const manual = extra.startsWith("manual-");
    if (manual && (!executive(i) || extra !== `manual-${i.channelId}`))
      throw Error("Executive Board only.");
    const name = i.fields.getTextInputValue("name").trim();
    if (!name) throw Error("Enter a server name.");
    const data = {
      name,
      ...(await inviteInfo(i.client, i.fields.getTextInputValue("invite"))),
    };
    const job = newJob(
      i.user.id,
      key as Submission["product"],
      data,
      manual || key === "channel" ? "instant" : "standard",
    );
    if (manual) {
      job.manual = true;
      job.targetChannel = i.channelId!;
    }
    if (key === "giveaway") {
      if (i.fields.getStringSelectValues("ack")[0] !== "yes")
        throw Error(
          "You must acknowledge that the sponsor funds the giveaway.",
        );
      job.prize = i.fields.getTextInputValue("prize").trim();
      job.duration = i.fields.getTextInputValue("duration").trim();
      giveawayEnd(Date.now(), job.duration);
      if (!job.prize) throw Error("Enter a giveaway prize.");
      job.ping = "everyone";
    } else {
      job.description = i.fields.getTextInputValue("description").trim();
      if (!job.description) throw Error("Enter a description.");
      job.ping = manual
        ? (i.fields.getStringSelectValues("ping")[0] as Ping)
        : key === "channel"
          ? "everyone"
          : (key as Ping);
    }
    if (key === "channel") {
      job.channelName = i.fields
        .getTextInputValue("channel")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80);
      if (!job.channelName) throw Error("Enter a valid channel name.");
    }
    let draft = false;
    let scheduledAt: number | undefined;
    await marketLock(async () => {
      const s = await loadMarket();
      if (manual) s.submissions.push(job);
      else {
        const e = s.entitlements.find(
          (x) =>
            x.id === extra &&
            x.owner === i.user.id &&
            !x.usedBy &&
            x.product === key,
        );
        if (!e) throw Error("Verified purchase unavailable.");
        if (
          key === "channel" &&
          i.fields.fields.has("extra") &&
          i.fields.getStringSelectValues("extra")[0] === "yes"
        ) {
          if (!availableMarketEntitlement(s, i.user.id, "giveaway"))
            throw Error("No verified giveaway is available.");
          job.id = e.id;
          job.state = "draft";
          const existing = s.submissions.findIndex((x) => x.id === job.id);
          if (existing >= 0) s.submissions[existing] = job;
          else s.submissions.push(job);
          draft = true;
        } else {
          if (key !== "channel") job.postage = getPostage(s, i.user.id).postage;
          consumeEntitlement(
            s,
            e.id,
            i.user.id,
            job,
            key === "channel" ? undefined : getPostage(s, i.user.id).postageId,
          );
        }
      }
      reserveMarketSlot(s);
      await saveMarket(s);
      scheduledAt = scheduledQueue(s).find((x) => x.job.id === job.id)?.at;
    });
    if (draft)
      return await reply(
        i,
        notice(
          "Add Giveaway Details",
          "Complete your sponsored giveaway before the channel is created.",
          [
            button(`channel-extra:${job.id}`, "Enter Giveaway Details"),
            button(`channel-skip:${job.id}`, "Continue Without Giveaway"),
          ],
        ),
      );
    await reply(
      i,
      notice(
        "Submission Received",
        scheduledAt
          ? `Your ${products[job.product].name} is queued for ${timestamp(scheduledAt)}.`
          : "Your submission is saved and will be published shortly.",
      ),
    );
    void marketTick(i.client);
  } catch (error) {
    console.error("Marketplace interaction failed:", error);
    const msg =
      error instanceof Error
        ? error.message
        : "Unable to complete this marketplace action.";
    if (i.deferred || i.replied)
      await i.editReply(notice("Marketplace", msg)).catch(console.error);
    else
      await i
        .reply({
          content: msg,
          flags: MessageFlags.Ephemeral,
          allowedMentions: none,
        })
        .catch(console.error);
  }
}
/** Save before external writes. Ambiguous delivery stops for staff review, never silently double-posts. */
async function publishJob(client: Client, s: MarketState, j: Submission) {
  j.state = "posting";
  await saveMarket(s);
  try {
    let ch: TextChannel;
    if (j.product === "channel") {
      const guild = await client.guilds.fetch(config.guildId),
        cat = await guild.channels.fetch(config.channels.paidChannelCategory);
      if (!cat || cat.type !== ChannelType.GuildCategory)
        throw Error("Invalid paid channel category.");
      const marker = `RD marketplace ${j.id}`;
      const all = await guild.channels.fetch();
      const old = all.find(
        (c) =>
          c?.type === ChannelType.GuildText &&
          c.parentId === cat.id &&
          c.topic === marker,
      );
      ch =
        old?.type === ChannelType.GuildText
          ? old
          : await guild.channels.create({
              name: j.channelName!,
              type: ChannelType.GuildText,
              parent: cat.id,
              topic: marker,
              reason: "Verified marketplace paid channel",
            });
      j.channelId = ch.id;
      j.expiresAt = Date.now() + config.marketplace.paidChannelDays * 86400000;
      await saveMarket(s);
      await ch.permissionOverwrites.edit(j.owner, {
        ViewChannel: true,
        ReadMessageHistory: true,
        SendMessages: true,
        AttachFiles: true,
        EmbedLinks: true,
      });
    } else
      ch = await textChannel(
        client,
        j.targetChannel ?? config.channels.advertisements,
      );
    if (j.product === "giveaway")
      j.endsAt = giveawayEnd(Date.now(), j.duration!);
    const p =
      j.product === "giveaway" ? giveawayPayload(j) : advertisementPayload(j);
    const message = await ch.send({ ...p, nonce: j.id, enforceNonce: true });
    j.messageId = message.id;
    j.channelId = ch.id;
    j.postedAt = Date.now();
    j.state = "posted";
    if (j.scheduled) finishScheduledSlot(s, j.postedAt);
    if (j.giveawayId) {
      const child = s.submissions.find((x) => x.id === j.giveawayId);
      if (child) child.targetChannel = ch.id;
    }
    await saveMarket(s);
    if (j.giveawayId) {
      const child = s.submissions.find(
        (x) =>
          x.id === j.giveawayId &&
          x.state === "queued" &&
          x.targetChannel === ch.id,
      );
      if (child) await publishJob(client, s, child);
    }
  } catch (e) {
    j.state = "review";
    if (j.scheduled) {
      s.lastScheduledAt = Date.now();
      delete s.nextScheduledAt;
      reserveMarketSlot(s);
    }
    await saveMarket(s);
    console.error("Marketplace publication requires staff review:", j.id, e);
    try {
      await (
        await textChannel(client, config.channels.marketplaceLogs)
      ).send({
        content: `Marketplace submission ${j.id} requires staff review. Verify whether it was posted before retrying.`,
        allowedMentions: none,
      });
    } catch {}
  }
}
async function updateGiveaway(client: Client, s: MarketState, j: Submission) {
  if (!j.channelId || !j.messageId || !j.endsAt) return;
  if (!j.ended && j.endsAt <= Date.now()) {
    const guild = await client.guilds.fetch(config.guildId),
      eligible: string[] = [];
    for (const id of j.entries) {
      try {
        await guild.members.fetch({ user: id, force: true });
        eligible.push(id);
      } catch (e) {
        if ((e as { code?: number }).code !== 10007) throw e;
      }
    }
    j.winner = eligible.length
      ? eligible[randomInt(eligible.length)]
      : undefined;
    j.ended = true;
    j.entriesDirty = true;
    await saveMarket(s);
  }
  if (j.entriesDirty) {
    const ch = await textChannel(client, j.channelId),
      m = await ch.messages.fetch(j.messageId);
    await m.edit({ ...giveawayPayload(j), allowedMentions: none });
    j.entriesDirty = false;
    await saveMarket(s);
  }
  if (j.ended && !j.endNotified) {
    const ch = await textChannel(client, j.channelId);
    await ch.send({
      content: j.winner
        ? `Congratulations <@${j.winner}>! The sponsor will verify your membership and arrange your prize.`
        : "Giveaway ended with no eligible entries.",
      allowedMentions: j.winner ? { users: [j.winner] } : none,
      nonce: "end" + j.id,
      enforceNonce: true,
    });
    j.endNotified = true;
    await saveMarket(s);
  }
}
let busy = false;
export async function marketTick(client: Client) {
  if (busy) return;
  busy = true;
  try {
    await marketLock(async () => {
      const s = await loadMarket();
      for (const j of s.submissions.filter((x) => x.state === "posting")) {
        j.state = "review";
        if (j.scheduled) {
          s.lastScheduledAt = Date.now();
          delete s.nextScheduledAt;
        }
        console.warn(
          "Uncertain marketplace publication requires staff review:",
          j.id,
        );
      }
      reserveMarketSlot(s);
      await saveMarket(s);
      for (const j of s.submissions
        .filter(
          (x) =>
            x.state === "queued" &&
            (x.postage === "instant" ||
              x.product === "channel" ||
              x.targetChannel) &&
            (!x.parentId || x.targetChannel),
        )
        .slice(0, 10))
        await publishJob(client, s, j);
      const due = scheduledQueue(s)[0];
      if (due && due.at <= Date.now()) {
        due.job.scheduled = true;
        await publishJob(client, s, due.job);
      }
      for (const j of s.submissions.filter(
        (x) => x.state === "posted" && x.product === "giveaway",
      ))
        try {
          await updateGiveaway(client, s, j);
        } catch (e) {
          console.warn("Giveaway update deferred", j.id, e);
        }
      for (const j of s.submissions.filter(
        (x) =>
          ["posted", "review"].includes(x.state) &&
          x.product === "channel" &&
          x.expiresAt &&
          x.expiresAt <= Date.now(),
      )) {
        try {
          if (j.channelId) {
            const ch = await client.channels.fetch(j.channelId).catch((e) => {
              if ((e as { code?: number }).code === 10003) return null;
              throw e;
            });
            if (ch) {
              if (
                ch.type !== ChannelType.GuildText ||
                ch.guildId !== config.guildId ||
                ch.parentId !== config.channels.paidChannelCategory ||
                ch.topic !== `RD marketplace ${j.id}`
              )
                throw Error(
                  "Paid channel identity changed; refusing deletion.",
                );
              await ch.delete("Paid channel 30-day expiry");
            }
          }
          j.state = "expired";
          await saveMarket(s);
        } catch (e) {
          console.warn("Paid channel expiration deferred", j.id, e);
        }
      }
      try {
        await sendLog(client, s);
      } catch (e) {
        console.warn("Marketplace purchase logs deferred", e);
      }
    });
  } catch (e) {
    console.error("Marketplace maintenance deferred", e);
  } finally {
    busy = false;
  }
}
let started = false;
export function startMarketplaceMaintenance(client: Client) {
  if (started) return;
  started = true;
  void marketTick(client);
  const timer = setInterval(() => void marketTick(client), 30000);
  timer.unref();
  const payments = setInterval(
    () => void sweepMarketPayments().catch(console.error),
    300000,
  );
  payments.unref();
}
