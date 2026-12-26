import { randomBytes, randomInt } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile, rename } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ChannelFlags,
  ContainerBuilder,
  FileUploadBuilder,
  FileBuilder,
  LabelBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  type Attachment,
  type ButtonInteraction,
  type Client,
  type GuildTextBasedChannel,
  type Interaction,
  type Message,
  type ModalSubmitInteraction,
  type User,
} from "discord.js";
import { config } from "./config.js";
import { emojiMention, type AppEmoji } from "./emojis.js";
import { chargedPrice, closeShirt, findSale, linkedRobloxId, shirtId, updateShirtPrice } from "./packageRoblox.js";
import { projectPath } from "./state.js";

type PackageField = keyof typeof config.packages.listingChannels;
type PackageStatus = "pending" | "approved" | "denied" | "sold";
type PackageFile = { name: string; path: string; contentType: string; size: number };

type PackageRecord = {
  id: string;
  field: PackageField;
  product: string;
  title: string;
  customizable: boolean;
  description: string;
  price: number;
  saleType: "singular" | "multiple";
  showcaseFiles: PackageFile[];
  deliveryFiles: PackageFile[];
  requestedBy: string;
  status: PackageStatus;
  createdAt: string;
  reviewMessageId?: string;
  listingMessageId?: string;
  listingThreadId?: string;
};

type PackageOrder = {
  id: string;
  packageId: string;
  buyerId: string;
  recipientId: string;
  gift: boolean;
  payment: "credits" | "roblox-manual" | "roblox";
  status: "pending-review" | "delivered" | "delivery-pending" | "cancelled" | "awaiting-payment" | "paid" | "sending" | "preparing" | "retired";
  amount: number;
  shirtUrl?: string;
  receipt?: string;
  assetId?: string;
  robloxId?: string;
  expiresAt?: string;
  transactionId?: string;
  checkoutKey?: string;
  shirtClosed?: boolean;
  closedAt?: string;
  createdAt: string;
  saleLogPending?: boolean;
  saleLogMessageId?: string;
  saleLogDelivery?: string;
  saleLogHoldPayout?: boolean;
  packerNotice?: "pending" | "sent" | "unavailable";
  supporterNotice?: "pending" | "sent";
  supporterVariant?: number;
};

export type CreditEntry = {
  id: string;
  userId: string;
  actorId: string;
  kind: "add" | "remove" | "purchase" | "refund";
  amount: number;
  before: number;
  after: number;
  createdAt: string;
  reference?: string;
};

type PackageStore = {
  packages: Record<string, PackageRecord>;
  orders: Record<string, PackageOrder>;
  credits: Record<string, number>;
  creditHistory: CreditEntry[];
};

type RequestPanel = { title: string; body: string; buttonLabel: string; messageId?: string };
type FirstStep = { field: PackageField; product: string; title: string; customizable: boolean };
type PurchaseSession = { packageId: string; kind?: "personal" | "gift"; recipientId?: string; shirtUrl?: string; orderId?: string; key: string };

const storePath = projectPath("data", "packages.json");
const panelPath = projectPath("data", "packageRequestMessage.json");
// Conservative bot upload limit; larger packages require private external storage.
const maxUploadBytes = 24 * 1024 * 1024;
const maxFileBytes = 10 * 1024 * 1024;
const fields = ["Liveries", "Clothing", "Development", "Branding"] as const;
const reviewRoles = [config.roles.executive, config.roles.coExecutive, config.roles.executivesBoard];
const firstSteps = new Map<string, FirstStep>();
const purchases = new Map<string, PurchaseSession>();
let writeQueue = Promise.resolve();
let packageBusy = false;

export function isPackageInteraction(interaction: Interaction): boolean {
  if (interaction.isButton() || interaction.isAnySelectMenu() || interaction.isModalSubmit()) {
    return interaction.customId.startsWith("pkg:");
  }
  return false;
}

export async function publishPackageRequestPanel(client: Client): Promise<void> {
  const channel = await client.channels.fetch(config.packages.requestPanelChannel).catch(() => null);
  if (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== config.guildId) {
    console.warn("Package request panel not posted: configured panel channel is unavailable.");
    return;
  }

  const panel = await readJson<RequestPanel>(panelPath);
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`## ${panel.title}\n${panel.body}`),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId("pkg:request")
          .setLabel(panel.buttonLabel)
          .setStyle(ButtonStyle.Primary),
      ),
    );

  let message: Message;
  if (panel.messageId) {
    const saved = await channel.messages.fetch(panel.messageId).catch(() => null);
    message = saved ? await saved.edit({ flags: [MessageFlags.IsComponentsV2], components: [container] }) :
      await channel.send({ flags: [MessageFlags.IsComponentsV2], components: [container] });
  } else {
    message = await channel.send({ flags: [MessageFlags.IsComponentsV2], components: [container] });
  }

  await writeJson(panelPath, { ...panel, messageId: message.id });
}

export async function handlePackageInteraction(interaction: Interaction): Promise<void> {
  if (!interaction.inGuild() || interaction.guildId !== config.guildId) return;
  if (packageBusy) return ephemeralMessage(interaction, "Another package action is processing. Please try again shortly.");
  packageBusy = true;
  try { await routePackageInteraction(interaction); } finally { packageBusy = false; }
}

async function routePackageInteraction(interaction: Interaction): Promise<void> {
  if (interaction.isModalSubmit()) {
    await handlePackageModal(interaction);
    return;
  }
  if (interaction.isButton()) await handlePackageButton(interaction);
}

async function handlePackageButton(interaction: ButtonInteraction): Promise<void> {
  const [scope, action, id] = interaction.customId.split(":");
  if (scope !== "pkg") return;

  if (action === "request") {
    await interaction.showModal(buildRequestModal());
    return;
  }
  if (action === "continue") {
    const step = firstSteps.get(`${interaction.user.id}:${id}`);
    if (!step) {
      await interaction.reply({ content: "That package form expired. Please start again.", flags: [MessageFlags.Ephemeral] });
      return;
    }
    await interaction.showModal(buildDetailsModal(id!));
    return;
  }
  if (action === "accept" || action === "deny") {
    if (action === "accept") await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
    const record = await getPackage(id!);
    if (!record || record.status !== "pending") {
      await ephemeralMessage(interaction, "This package is no longer awaiting review.");
      return;
    }
    if (!isReviewer(interaction)) {
      await ephemeralMessage(interaction, "Only package management can review submissions.");
      return;
    }
    if (action === "deny") {
      await interaction.showModal(buildDenialModal(id!));
      return;
    }
    await approvePackage(interaction, record);
    return;
  }
  if (action === "buy") {
    const record = await getPackage(id!);
    if (!record || (record.status !== "approved" && record.status !== "sold")) {
      await ephemeralMessage(interaction, "This package is not available for purchase.");
      return;
    }
    if (record.saleType === "singular" && record.status === "sold") {
      await ephemeralMessage(interaction, "This singular-sale package has already been sold.");
      return;
    }
    const key = randomBytes(6).toString("hex");
    purchases.set(interaction.user.id, { packageId: record.id, key });
    await showRecipientForm(interaction, record, key);
    return;
  }
  if (id && ["method-roblox", "shirt-new", "paid", "back"].includes(action ?? "") && purchases.get(interaction.user.id)?.key !== id) {
    const saved = Object.values((await loadStore()).orders).find(order => order.checkoutKey === id && order.buyerId === interaction.user.id && ["awaiting-payment", "paid"].includes(order.status));
    if (saved) purchases.set(interaction.user.id, { packageId: saved.packageId, key: id, kind: saved.gift ? "gift" : "personal", recipientId: saved.recipientId, orderId: saved.id });
  }
  if (["method-roblox", "shirt-new", "method-stripe", "method-credits", "paid", "back"].includes(action ?? "") && purchases.get(interaction.user.id)?.key !== id) {
    return ephemeralMessage(interaction, "This checkout is no longer active. Open the current checkout.");
  }
  if (action === "method-roblox") {
    await showRobloxPayment(interaction, false);
    return;
  }
  if (action === "shirt-new") {
    await showRobloxPayment(interaction, true);
    return;
  }
  if (action === "method-stripe") {
    await ephemeralMessage(interaction, "Stripe is reserved for the future; checkout is not connected yet.");
    return;
  }
  if (action === "method-credits") {
    const session = purchases.get(interaction.user.id);
    if (!session) {
      await ephemeralMessage(interaction, "Your purchase session expired. Start again from the package listing.");
      return;
    }
    await payWithCredits(interaction, session);
    return;
  }
  if (action === "paid") {
    await verifyRobloxPayment(interaction);
    return;
  }
  if (action === "back") {
    const session = purchases.get(interaction.user.id);
    if (session) await showPaymentMethods(interaction, session);
    else await ephemeralMessage(interaction, "Your purchase session expired. Start again from the package listing.");
    return;
  }
  if (action === "pay-confirm" || action === "pay-reject") {
    await reviewManualPayment(interaction, id!, action === "pay-confirm");
    return;
  }
  if (action === "ticket") {
    await ephemeralMessage(interaction, "Customization support is opened after a customizable package is purchased.");
  }
}

async function handlePackageModal(interaction: ModalSubmitInteraction): Promise<void> {
  const [scope, action, id] = interaction.customId.split(":");
  if (scope !== "pkg") return;

  if (action === "purchase-form") {
    const session = purchases.get(interaction.user.id);
    if (!session || session.key !== id) return ephemeralMessage(interaction, "This checkout expired.");
    const kind = interaction.fields.getStringSelectValues("recipient")[0];
    const gift = interaction.fields.getSelectedUsers("gift", false)?.first();
    if (kind !== "personal" && kind !== "gift") return ephemeralMessage(interaction, "Select a recipient type.");
    if (kind === "gift" && (!gift || gift.bot || !interaction.fields.getSelectedMembers("gift")?.has(gift.id))) return ephemeralMessage(interaction, "Select a valid server member for the gift.");
    session.kind = kind;
    session.recipientId = kind === "personal" ? interaction.user.id : gift!.id;
    await showPaymentMethods(interaction, session);
    return;
  }

  if (action === "request-form") {
    const field = interaction.fields.getStringSelectValues("field")[0] as PackageField;
    const customizable = interaction.fields.getStringSelectValues("customizable")[0] === "yes";
    const step: FirstStep = {
      field,
      product: interaction.fields.getTextInputValue("product").trim(),
      title: interaction.fields.getTextInputValue("title").trim(),
      customizable,
    };
    if (!fields.includes(field) || !step.product || !step.title) {
      await ephemeralMessage(interaction, "Complete every required field and try again.");
      return;
    }
    const key = randomBytes(5).toString("hex");
    firstSteps.set(`${interaction.user.id}:${key}`, step);
    await interaction.reply({
      flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2],
      components: [
        new ContainerBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent("## Package submission\nYour first step is saved. Continue to add the description, price, sale type, showcase files, and delivery files."))
          .addActionRowComponents(
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder().setCustomId(`pkg:continue:${key}`).setLabel("Continue").setStyle(ButtonStyle.Primary),
            ),
          ),
      ],
    });
    return;
  }

  if (action === "details-form") {
    const step = firstSteps.get(`${interaction.user.id}:${id}`);
    if (!step) {
      await ephemeralMessage(interaction, "That package form expired. Please start again.");
      return;
    }
    const priceText = interaction.fields.getTextInputValue("price").trim();
    const price = Number(priceText);
    const saleType = interaction.fields.getStringSelectValues("sale-type")[0];
    const showcase = interaction.fields.getUploadedFiles("showcase-files", true);
    const delivery = interaction.fields.getUploadedFiles("delivery-files", true);
    if (!Number.isSafeInteger(price) || price > 1000000 || price < 1 || !["singular", "multiple"].includes(saleType)) {
      await ephemeralMessage(interaction, "Price must be a whole number between 1 and 1,000,000, and choose a sale type.");
      return;
    }
    if ([...showcase.values(), ...delivery.values()].some(file => file.size > maxFileBytes) || [...showcase.values(), ...delivery.values()].reduce((total, file) => total + file.size, 0) > maxUploadBytes) return ephemeralMessage(interaction, "For reliable Discord delivery, each file must be at most 10 MB and all files together at most 24 MB.");
    if (showcase.size + delivery.size > 20 || showcase.size === 0 || delivery.size === 0) {
      await ephemeralMessage(interaction, "Add at least one showcase file and one delivery file (up to 10 of each).");
      return;
    }
    if (!validSnowflake(config.packages.reviewChannel)) {
      await ephemeralMessage(interaction, "Package review is not configured yet. Ask management to set packages.reviewChannel in src/config.ts.");
      return;
    }
    await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
    const reviewChannel = await interaction.client.channels.fetch(config.packages.reviewChannel).catch(() => null);
    if (!reviewChannel || reviewChannel.type !== ChannelType.GuildText || reviewChannel.guildId !== config.guildId || reviewChannel.permissionsFor(reviewChannel.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)) {
      await ephemeralMessage(interaction, "The configured package review channel is unavailable. Please contact management.");
      return;
    }

    const packageId = randomBytes(7).toString("hex");
    const packageDir = projectPath("data", "package-files", packageId);
    const posted: Message[] = [];
    let saved = false;
    try {
      const showcaseFiles = await persistUploads(showcase.values(), packageDir, "showcase");
      const deliveryFiles = await persistUploads(delivery.values(), packageDir, "delivery");
      const record: PackageRecord = {
        id: packageId,
        ...step,
        description: interaction.fields.getTextInputValue("description").trim(),
        price,
        saleType: saleType as PackageRecord["saleType"],
        showcaseFiles,
        deliveryFiles,
        requestedBy: interaction.user.id,
        status: "pending",
        createdAt: new Date().toISOString(),
      };
      const reviewMessage = await reviewChannel.send(buildReviewPayload(record));
      posted.push(reviewMessage);
      if (record.showcaseFiles.length + record.deliveryFiles.length > 10) {
        posted.push(await reviewChannel.send(buildPrivateReviewPayload(record)));
      }
      record.reviewMessageId = reviewMessage.id;
      await updateStore((store) => ({ ...store, packages: { ...store.packages, [record.id]: record } }));
      saved = true;
      firstSteps.delete(`${interaction.user.id}:${id}`);
      await interaction.editReply("Your package was submitted for management review.");
    } catch (error) {
      if (!saved) {
        await Promise.all(posted.map(message => message.delete().catch(() => undefined)));
        await rm(packageDir, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
    return;
  }

  if (action === "deny-form") {
    const record = await getPackage(id!);
    if (!record || record.status !== "pending" || !isReviewer(interaction)) {
      await ephemeralMessage(interaction, "This package cannot be denied by this account.");
      return;
    }
    const reason = interaction.fields.getTextInputValue("reason").trim();
    if (!reason) {
      await ephemeralMessage(interaction, "A denial reason is required.");
      return;
    }
    record.status = "denied";
    await updateStore((store) => ({ ...store, packages: { ...store.packages, [record.id]: record } }));
    await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
    await interaction.message?.edit({ components: [buildReviewPayload(record).components![0] as ContainerBuilder] }).catch(() => undefined);
    await notifyRequester(interaction.client, record, "packageDenialMessage.json", { reason });
    await interaction.editReply("Package denied and the requester was notified.");
  }
}

async function approvePackage(interaction: ButtonInteraction, record: PackageRecord): Promise<void> {
  const targetId = config.packages.listingChannels[record.field];
  if (!validSnowflake(targetId)) {
    await interaction.editReply(`Set the ${record.field} listing channel in src/config.ts before approving this request.`);
    return;
  }
  let channel;
  try {
    channel = await interaction.client.channels.fetch(targetId, { force: true });
  } catch (error) {
    const code = (error as { code?: number | string }).code;
    console.error(`Listing channel ${targetId}: ${code ?? "unknown"}`, error instanceof Error ? error.message : "Fetch failed");
    await interaction.editReply(`Cannot access the ${record.field} listing channel (<#${targetId}>). Discord error ${code ?? "unknown"}. Check its ID and the bot's View Channel permission.`);
    return;
  }
  if (!channel || !("guildId" in channel) || channel.guildId !== config.guildId) {
    await interaction.editReply(`The ${record.field} listing channel (${targetId}) cannot be accessed in this server. Check the ID and View Channel permission.`);
    return;
  }
  try {
    // A package created on a different host may have metadata but not its uploads.
    await Promise.all([...record.showcaseFiles, ...record.deliveryFiles].map(file => access(projectPath(file.path))));
  } catch {
    await interaction.editReply("This package's stored files are missing on this host. Submit the package again on the host that will run the bot, or restore its private data/package-files directory.");
    return;
  }
  const payload = buildListingPayload(record);
  try {
    if (channel.type === ChannelType.GuildForum || channel.type === ChannelType.GuildMedia) {
      const permissions = channel.permissionsFor(interaction.client.user!);
      if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles])) {
        await interaction.editReply(`Missing View Channel, Send Messages/Create Posts or Attach Files in <#${targetId}>.`);
        return;
      }
      const tag = channel.availableTags.find(tag => !tag.moderated);
      if (channel.flags.has(ChannelFlags.RequireTag) && !tag) {
        await interaction.editReply(`The forum <#${targetId}> requires a tag, but no unmoderated tag is available. Add a usable tag or turn off Require Tags.`);
        return;
      }
      const thread = await channel.threads.create({
        name: record.title.slice(0, 100),
        message: payload,
        ...(channel.flags.has(ChannelFlags.RequireTag) && tag ? { appliedTags: [tag.id] } : {}),
      });
      record.listingThreadId = thread.id;
      record.listingMessageId = thread.id;
    } else if (channel.isSendable()) {
      const listing = await channel.send(payload);
      record.listingMessageId = listing.id;
    } else {
      await interaction.editReply(`The ${record.field} listing channel is not a text, thread, or forum channel.`);
      return;
    }
  } catch (error) {
    const code = (error as { code?: number | string }).code;
    const detail = error instanceof Error ? error.message.split("\n")[0].slice(0, 250) : "Unknown error";
    console.error(`Unable to post package to ${targetId}: ${code ?? "unknown"} ${detail}`);
    await interaction.editReply(`Cannot post to <#${targetId}>. ${code ? `Discord error ${code}: ` : ""}${detail}. Check Send Messages/Create Posts, Attach Files and forum tags.`);
    return;
  }
  record.status = "approved";
  await updateStore((store) => ({ ...store, packages: { ...store.packages, [record.id]: record } }));
  await interaction.message.edit({ components: buildReviewPayload(record).components }).catch(console.error);
  await notifyRequester(interaction.client, record, "packageApproveMessage.json").catch(console.error);
  await interaction.editReply(`Approved and posted to <#${record.listingThreadId ?? channel.id}>.`);
}

async function showRecipientForm(interaction: ButtonInteraction, record: PackageRecord, key: string): Promise<void> {
  await interaction.showModal(new ModalBuilder().setCustomId(`pkg:purchase-form:${key}`).setTitle("Purchase Package")
    .addLabelComponents(
      new LabelBuilder().setLabel("Recipient").setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId("recipient").setPlaceholder("Choose personal or gift").addOptions({ label: "Personal", value: "personal" }, { label: "Gift", value: "gift" })),
      new LabelBuilder().setLabel("Gift Recipient (required if Gift)").setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId("gift").setPlaceholder("Select who should receive this gift").setRequired(false).setMinValues(0).setMaxValues(1)),
    ));
}

async function showPaymentMethods(interaction: ButtonInteraction | ModalSubmitInteraction, session: PurchaseSession): Promise<void> {
  const record = await getPackage(session.packageId);
  if (!record || record.status !== "approved") return ephemeralMessage(interaction, "This package is no longer available.");
  const balance = (await loadStore()).credits[interaction.user.id] ?? 0;
  const container = new ContainerBuilder().clearAccentColor()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## Payment Method\nPlease select how you'd like to pay for **${record.title}**. You may also apply your Robux credits balance towards this payment.`))
    .addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`pkg:method-roblox:${session.key}`).setLabel("Roblox Select (Shirt)").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`pkg:method-stripe:${session.key}`).setLabel("USD (Stripe)").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`pkg:method-credits:${session.key}`).setLabel(`Pay with Credits (R$${balance})`).setStyle(ButtonStyle.Secondary).setDisabled(balance < record.price),
    ));
  if (interaction.isModalSubmit()) await interaction.reply({ flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2], components: [container] });
  else await interaction.update({ components: [container] });
}

function activeOrder(order: PackageOrder): boolean {
  return ["paid", "sending", "pending-review", "preparing", "awaiting-payment"].includes(order.status);
}

async function showRobloxPayment(interaction: ButtonInteraction, chooseAnother: boolean): Promise<void> {
  const session = purchases.get(interaction.user.id);
  const record = session ? await getPackage(session.packageId) : undefined;
  if (!session || !record || record.status !== "approved" || !session.kind || !session.recipientId) return ephemeralMessage(interaction, "This checkout is unavailable.");
  await interaction.deferUpdate();
  try {
    const store = await loadStore();
    const existing = session.orderId ? store.orders[session.orderId] : undefined;
    if (record.saleType === "singular" && Object.values(store.orders).some(order => order.packageId === record.id && order.id !== existing?.id && (activeOrder(order) || (order.status === "retired" && order.buyerId !== interaction.user.id)))) throw new Error("This package is reserved by another buyer.");
    if (Object.values(store.orders).some(order => order.buyerId === interaction.user.id && order.id !== existing?.id && activeOrder(order))) throw new Error("You already have an active payment. Finish it before starting another.");
    let order = existing;
    if (existing && ["paid", "sending", "delivered", "preparing"].includes(existing.status)) throw new Error("This payment has already been processed.");
    if (existing?.status === "awaiting-payment" && (Date.parse(existing.expiresAt ?? "") <= Date.now() || existing.shirtClosed)) throw new Error("This payment has expired. If you paid, press I've Paid or open a support ticket. Unpaid reservations are reconciled automatically.");
    if (!existing || chooseAnother || !activeOrder(existing)) {
      const robloxId = await linkedRobloxId(interaction.user.id);
      const choices = [...new Set(config.packages.paymentShirtUrls)].filter(url => {
        const assetId = shirtId(url);
        return assetId && assetId !== existing?.assetId && !Object.values(store.orders).some(item => item.assetId === assetId && (activeOrder(item) || !item.shirtClosed || (item.status === "retired")));
      });
      if (!choices.length) throw new Error("No payment shirts are available. Try again later or contact management.");
      const url = choices[randomInt(choices.length)];
      const assetId = shirtId(url)!;
      const amount = chargedPrice(record.price);
      if (existing?.status === "awaiting-payment") {
        await retireShirt(existing);
        const sale = await checkOrderSale(existing, store);
        if (sale) {
          existing.status = "paid";
          existing.transactionId = sale;
          await updateStore(current => { current.orders[existing.id] = existing; return current; });
          throw new Error("A payment was found on your previous shirt. Press I've Paid to receive your package.");
        }
        existing.status = "retired";
        await updateStore(current => { current.orders[existing.id] = existing; return current; });
      }
      const now = new Date();
      order = { checkoutKey: session.key, id: randomBytes(12).toString("hex"), packageId: record.id, buyerId: interaction.user.id, recipientId: session.recipientId, gift: session.kind === "gift", payment: "roblox", status: "preparing", amount, assetId, robloxId, shirtUrl: url, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 3600000).toISOString() };
      const next = order;
      await updateStore(current => { current.orders[next.id] = next; return current; });
      session.orderId = order.id;
      try {
        await updateShirtPrice(assetId, amount);
        order.status = "awaiting-payment";
        await updateStore(current => { current.orders[next.id] = next; return current; });
      } catch (error) {
        console.warn("Package checkout event:", order.id);
        throw error;
      }
      console.warn("Package checkout event:", order.id);
    }
    if (!order?.shirtUrl) throw new Error("Payment shirt is missing.");
    const container = new ContainerBuilder().clearAccentColor()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## Payment Required\nPayment is required for **${record.title}**. Please pay via the button below. This payment will expire <t:${Math.floor(Date.parse(order.expiresAt!) / 1000)}:R>.\n\n-# Charged price: ${order.amount} R$ (includes Roblox TAX fees)`))
      .addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setLabel("Purchase").setStyle(ButtonStyle.Link).setURL(order.shirtUrl),
        new ButtonBuilder().setCustomId(`pkg:paid:${session.key}`).setLabel("I've Paid").setStyle(ButtonStyle.Success),
      ))
      .addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`pkg:shirt-new:${session.key}`).setLabel("Already Own This? Get a Different One").setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`pkg:back:${session.key}`).setLabel("Go Back").setStyle(ButtonStyle.Secondary),
      ));
    await interaction.editReply({ components: [container] });
  } catch (error) {
    await interaction.followUp({ content: error instanceof Error ? error.message : "Roblox checkout unavailable.", flags: [MessageFlags.Ephemeral] });
  }
}

async function verifyRobloxPayment(interaction: ButtonInteraction): Promise<void> {
  const session = purchases.get(interaction.user.id);
  const store = await loadStore();
  const order = session?.orderId ? store.orders[session.orderId] : undefined;
  if (!order || order.buyerId !== interaction.user.id || !order.assetId || !order.robloxId || !order.expiresAt) return ephemeralMessage(interaction, "No active Roblox payment found.");
  if (!["awaiting-payment", "paid"].includes(order.status)) return ephemeralMessage(interaction, "This order cannot be claimed again.");
  await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
  if (order.status === "awaiting-payment") {
    const transactionId = await checkOrderSale(order, store);
    if (!transactionId) return void await interaction.editReply("No matching purchase found yet. Wait for Roblox sales logs to update, then press I've Paid again. Do not purchase twice.");
    order.transactionId = transactionId;
    order.status = "paid";
    await updateStore(current => { current.orders[order.id] = order; return current; });
  }
  const delivered = await deliverOrder(interaction.client, order, false);
  if (order.assetId) await retireShirt(order).catch(console.error);
  purchases.delete(interaction.user.id);
  try {
    await interaction.editReply(delivered ? `Payment verified. Package and receipt delivered to <@${order.recipientId}> by DM.` : supportDeliveryMessage(order));
  } finally {
    await removeSoldListing(interaction.client, order);
  }
}

async function reviewManualPayment(interaction: ButtonInteraction, orderId: string, confirm: boolean): Promise<void> {
  if (!isReviewer(interaction)) return ephemeralMessage(interaction, "Only package management can verify payments.");
  const store = await loadStore();
  const order = store.orders[orderId];
  if (!order || order.status !== "pending-review") return ephemeralMessage(interaction, "This payment is no longer awaiting review.");
  if (!confirm) {
    order.status = "cancelled";
    await updateStore((current) => ({ ...current, orders: { ...current.orders, [order.id]: order } }));
    await interaction.message.edit({ content: `${interaction.message.content}\nRejected by <@${interaction.user.id}>.`, components: [] });
    await ephemeralMessage(interaction, "Payment claim rejected.");
    return;
  }
  await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
  const delivered = await deliverOrder(interaction.client, order, false);
  try {
    await interaction.message.edit({ content: `${interaction.message.content}\nConfirmed by <@${interaction.user.id}>.`, components: [] }).catch(console.error);
    await interaction.editReply(delivered ? "Payment confirmed and package delivered." : supportDeliveryMessage(order));
  } finally {
    await removeSoldListing(interaction.client, order);
  }
}

async function payWithCredits(interaction: ButtonInteraction, session: PurchaseSession): Promise<void> {
  const record = await getPackage(session.packageId);
  if (!record || record.status !== "approved" || !session.recipientId || !session.kind) return ephemeralMessage(interaction, "Your purchase session expired. Start again from the package listing.");
  const store = await loadStore();
  if (Object.values(store.orders).some(order => (activeOrder(order) || order.status === "retired") && (order.buyerId === interaction.user.id || (record.saleType === "singular" && order.packageId === record.id)))) return ephemeralMessage(interaction, "An active payment already exists for this checkout.");
  const balance = store.credits[interaction.user.id] ?? 0;
  if (balance < record.price) return ephemeralMessage(interaction, `Not enough credits. Balance: ${balance} Rs$; required: ${record.price} Rs$.`);
  await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
  const order: PackageOrder = {
    id: randomBytes(7).toString("hex"), packageId: record.id, buyerId: interaction.user.id,
    recipientId: session.recipientId, gift: session.kind === "gift", payment: "credits",
    status: "paid", amount: record.price, createdAt: new Date().toISOString(),
  };
  await updateStore(current => {
    applyCreditChange(current, order.buyerId, order.buyerId, "purchase", record.price, order.id);
    current.orders[order.id] = order;
    return current;
  });
  // Purchases are logged in the package sales channel; credit usage remains in the ledger.
  try {
    const delivered = await deliverOrder(interaction.client, order, false);
    purchases.delete(interaction.user.id);
    try {
      await interaction.editReply(delivered ? `Credits accepted. Package and receipt sent to <@${order.recipientId}> by DM.` : supportDeliveryMessage(order));
    } finally {
      await removeSoldListing(interaction.client, order);
    }
  } catch (error) {
    if (order.status === "paid") {
      await updateStore(current => {
        applyCreditChange(current, order.buyerId, order.buyerId, "refund", record.price, order.id);
        current.orders[order.id] = { ...order, status: "cancelled" };
        return current;
      });
      // The refund remains in credit history.
    }
    throw error;
  }
}

function supportDeliveryMessage(order: PackageOrder): string {
  return `Payment confirmed, but automatic DM delivery could not complete. Please open a support ticket and provide order **${order.receipt ?? order.id}**. Do not pay again.`;
}

type PackageDeliveryTemplate = {
  title: string;
  body: string;
  footer?: string;
};

export function buildPackageDeliveryPayload(record: PackageRecord, order: PackageOrder, receipt: string, template: PackageDeliveryTemplate) {
  const container = new ContainerBuilder().clearAccentColor().addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`## ${replaceTokens(template.title, record, order, receipt)}`),
    new TextDisplayBuilder().setContent(replaceTokens(template.body, record, order, receipt)),
  );
  const files = record.deliveryFiles.map(file => new AttachmentBuilder(projectPath(file.path), { name: file.name }));
  for (const file of record.deliveryFiles) {
    container.addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`));
  }
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`-# ${replaceTokens(template.footer || "Order #: {order}", record, order, receipt)}`),
  );
  return { flags: [MessageFlags.IsComponentsV2] as const, components: [container], files, allowedMentions: { parse: [] as [] } };
}

async function deliverOrder(client: Client, order: PackageOrder, removeListing = true): Promise<boolean> {
  const record = await getPackage(order.packageId);
  if (!record || record.status !== "approved") throw new Error("Package is no longer available. Contact management for payment recovery.");
  if (["delivered", "delivery-pending", "sending"].includes(order.status)) throw new Error("Order already processed or needs management recovery.");
  const store = await loadStore();
  const receipt = order.receipt ?? createReceipt(store);
  order.receipt = receipt;
  order.status = "sending";
  await updateStore(current => { current.orders[order.id] = order; return current; });
  let delivered = false;
  try {
    const template = await readJson<PackageDeliveryTemplate>(projectPath("data", "packageDeliveryMessage.json"));
    const recipient = await client.users.fetch(order.recipientId);
    await recipient.send(buildPackageDeliveryPayload(record, order, receipt, template));
    delivered = true;
  } catch (error) {
    console.error(`Package delivery requires support (${receipt}):`, error);
  }
  order.status = delivered ? "delivered" : "delivery-pending";
  order.saleLogPending = true;
  order.saleLogDelivery = delivered ? "Sent by DM" : "Pending — support ticket required";
  order.packerNotice = "pending";
  order.supporterNotice = "pending";
  await updateStore(current => {
    // Rotate announcement wording for each new sale and preserve it for retries.
    order.supporterVariant = Object.values(current.orders).filter(item => item.supporterVariant !== undefined).length % supporterMessages.length;
    return {
      ...current,
      orders: { ...current.orders, [order.id]: order },
      packages: { ...current.packages, [record.id]: record.saleType === "singular" ? { ...record, status: "sold" } : record },
    };
  });
  await logPackage(client, record, order, order.saleLogDelivery).catch(error => console.error(`Package log pending (${receipt}):`, error instanceof Error ? error.message : error));
  await sendSaleNotifications(client, record, order);
  if (record.customizable) await createCustomizationTicket(client, record, order).catch(error => console.error("Customization ticket failed:", receipt, error));
  if (removeListing) await removeSoldListing(client, order);
  return delivered;
}

async function removeSoldListing(client: Client, order: PackageOrder): Promise<void> {
  const record = await getPackage(order.packageId);
  if (!record || record.status !== "sold" || record.saleType !== "singular" || !record.listingMessageId) return;
  try {
    const channel = await client.channels.fetch(record.listingThreadId ?? config.packages.listingChannels[record.field]);
    if (record.listingThreadId && channel?.isThread()) await channel.delete();
    else if (channel?.isTextBased() && "messages" in channel) await channel.messages.delete(record.listingMessageId);
  } catch (error) {
    if (![10003, 10008].includes(Number((error as { code?: number | string })?.code))) console.error(`Unable to remove sold listing ${record.id}:`, error instanceof Error ? error.message : error);
  }
}

async function createCustomizationTicket(client: Client, record: PackageRecord, order: PackageOrder): Promise<void> {
  if (!validSnowflake(config.packages.customizationTicketCategory)) throw new Error("Customization category not configured.");
  const guild = await client.guilds.fetch(config.guildId);
  const recipient = await guild.members.fetch(order.recipientId).catch(() => null);
  const buyer = await guild.members.fetch(order.buyerId).catch(() => null);
  if (!recipient) throw new Error("Ticket recipient is no longer in the server.");
  const safeName = `package-${record.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}-${order.id.slice(0, 5)}`;
  const category = await guild.channels.fetch(config.packages.customizationTicketCategory).catch(() => null);
  if (category?.type !== ChannelType.GuildCategory) throw new Error("Customization category is unavailable.");
  const ticket = await guild.channels.create({
    name: safeName,
    type: ChannelType.GuildText,
    parent: config.packages.customizationTicketCategory,
    permissionOverwrites: [
      { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
      ...(client.user ? [{ id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] }] : []),
      { id: recipient.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] },
      ...(buyer && buyer.id !== recipient.id ? [{ id: buyer.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] }] : []),
      ...reviewRoles.map((roleId) => ({ id: roleId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] })),
    ],
  });
  await ticket.send(`Customization ticket for **${record.title}**. Buyer: <@${order.buyerId}>. Recipient: <@${order.recipientId}>. Order: ${order.receipt}.`);
}

function buildRequestModal(): ModalBuilder {
  return new ModalBuilder()
    .setCustomId("pkg:request-form")
    .setTitle("Submit Package (1/2)")
    .addLabelComponents(
      new LabelBuilder().setLabel("Field").setStringSelectMenuComponent(
        new StringSelectMenuBuilder().setCustomId("field").setPlaceholder("Select a field").addOptions(fields.map((value) => ({ label: value, value }))),
      ),
      inputLabel("product", "Product", "For example: Liveries", TextInputStyle.Short, 100),
      inputLabel("title", "Title", "The title of this package", TextInputStyle.Short, 100),
      new LabelBuilder().setLabel("Customizable?").setStringSelectMenuComponent(
        new StringSelectMenuBuilder().setCustomId("customizable").setPlaceholder("Is this package customizable?").addOptions(
          { label: "No", value: "no" }, { label: "Yes", value: "yes" },
        ),
      ),
    );
}

function buildDetailsModal(key: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(`pkg:details-form:${key}`)
    .setTitle("Submit Package (2/2)")
    .addLabelComponents(
      inputLabel("description", "Description / Contents", "What is included in this package?", TextInputStyle.Paragraph, 2000),
      inputLabel("price", "Price (tax not included)", "Whole number of Rs$", TextInputStyle.Short, 12),
      new LabelBuilder().setLabel("Sale type").setStringSelectMenuComponent(
        new StringSelectMenuBuilder().setCustomId("sale-type").setPlaceholder("Select sale type").addOptions(
          { label: "Singular Sale", value: "singular", description: "Sold once, then delisted." },
          { label: "Multiple Sales", value: "multiple", description: "Remains listed for repeat purchases." },
        ),
      ),
      new LabelBuilder().setLabel("Showcase Files").setDescription("Public preview files. Add 1–10 files.").setFileUploadComponent(
        new FileUploadBuilder().setCustomId("showcase-files").setMinValues(1).setMaxValues(10).setRequired(true),
      ),
      new LabelBuilder().setLabel("Delivery Files").setDescription("Private files sent to the buyer. Add 1–10 files.").setFileUploadComponent(
        new FileUploadBuilder().setCustomId("delivery-files").setMinValues(1).setMaxValues(10).setRequired(true),
      ),
    );
}

function buildDenialModal(packageId: string): ModalBuilder {
  return new ModalBuilder().setCustomId(`pkg:deny-form:${packageId}`).setTitle("Deny Package")
    .addLabelComponents(inputLabel("reason", "Reason for denial", "Explain why this package was denied.", TextInputStyle.Paragraph, 1000));
}

function inputLabel(id: string, label: string, placeholder: string, style: TextInputStyle, max: number): LabelBuilder {
  return new LabelBuilder().setLabel(label).setTextInputComponent(
    new TextInputBuilder().setCustomId(id).setStyle(style).setPlaceholder(placeholder).setRequired(true).setMaxLength(max),
  );
}

function buildReviewPayload(record: PackageRecord) {
  const container = new ContainerBuilder().clearAccentColor()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${record.title}\n**Field:** ${record.field} · **Product:** ${record.product}\n**Price:** ${record.price} Rs$ · **Type:** ${record.saleType === "singular" ? "Singular Sale" : "Multiple Sales"}\n**Customizable:** ${record.customizable ? "Yes" : "No"}\n**Requested by:** <@${record.requestedBy}>\n\n${record.description}`));
  addShowcase(container, record.showcaseFiles);
  const includeDelivery = record.showcaseFiles.length + record.deliveryFiles.length <= 10;
  container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**Delivery Files**\n${record.deliveryFiles.map(file => file.name).join("\n")}`));
  if (includeDelivery) for (const file of record.deliveryFiles) container.addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`));
  if (record.status === "pending") {
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`pkg:accept:${record.id}`).setLabel("Accept").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`pkg:deny:${record.id}`).setLabel("Deny").setStyle(ButtonStyle.Danger),
      ),
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**Review status:** ${record.status}`));
  }
  return { flags: [MessageFlags.IsComponentsV2] as const, components: [container], files: fileAttachments(includeDelivery ? [...record.showcaseFiles, ...record.deliveryFiles] : record.showcaseFiles), allowedMentions: { parse: [] as [] } };
}

function buildPrivateReviewPayload(record: PackageRecord) {
  const container = new ContainerBuilder().clearAccentColor().addTextDisplayComponents(new TextDisplayBuilder().setContent(`**Private delivery files — ${record.title}**\nPackage ID: ${record.id}`));
  for (const file of record.deliveryFiles) container.addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`));
  return { flags: [MessageFlags.IsComponentsV2] as const, components: [container], files: fileAttachments(record.deliveryFiles), allowedMentions: { parse: [] as [] } };
}

function buildListingPayload(record: PackageRecord) {
  const container = new ContainerBuilder().clearAccentColor()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${record.title}\n- **Packer:** <@${record.requestedBy}>\n- **Product:** ${record.product}\n- **Description/Contents:**`));
  for (const chunk of record.description.match(/[\s\S]{1,1900}/g) ?? ["No description provided."]) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(chunk));
  }
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`- **Price:** ${record.price}R$\n- **Customizable:** ${record.customizable ? "Yes" : "No"}`));
  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`pkg:buy:${record.id}`).setLabel("Claim/Purchase Package").setStyle(ButtonStyle.Primary),
    ),
  );
  addShowcase(container, record.showcaseFiles);
  return { flags: [MessageFlags.IsComponentsV2] as const, components: [container], files: fileAttachments(record.showcaseFiles), allowedMentions: { parse: [] as [] } };
}

function addShowcase(container: ContainerBuilder, files: PackageFile[]): void {
  const media = files.filter((file) => /^(image\/|video\/)/.test(file.contentType));
  const links = files.filter((file) => !media.includes(file));
  if (media.length) {
    container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
      media.map((file) => new MediaGalleryItemBuilder().setURL(`attachment://${file.name}`).setDescription(file.name.slice(0, 100))),
    ));
  }
  if (links.length) {
    container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    for (const file of links) container.addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`));
  }
}

async function persistUploads(attachments: Iterable<Attachment>, baseDir: string, group: string): Promise<PackageFile[]> {
  const files: PackageFile[] = [];
  let totalSize = 0;
  const directory = path.join(baseDir, group);
  await mkdir(directory, { recursive: true });
  for (const [index, attachment] of [...attachments].entries()) {
    totalSize += attachment.size;
    if (attachment.size > maxFileBytes || totalSize > maxUploadBytes) throw new Error("Package uploads exceed the configured Discord delivery limit.");
    const safeName = path.basename(attachment.name).replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || `file-${index + 1}`;
    const name = `${group}-${index + 1}-${safeName}`;
    const response = await fetch(attachment.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok || !response.body) throw new Error(`Could not download uploaded file ${safeName}.`);
    await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), createWriteStream(path.join(directory, name)));
    files.push({ name, path: path.relative(projectPath(), path.join(directory, name)), contentType: attachment.contentType ?? "application/octet-stream", size: attachment.size });
  }
  return files;
}

function fileAttachments(files: PackageFile[]): AttachmentBuilder[] {
  return files.map((file) => new AttachmentBuilder(projectPath(file.path), { name: file.name }));
}

async function notifyRequester(client: Client, record: PackageRecord, templateFile: string, extra: Record<string, string> = {}): Promise<void> {
  const template = await readJson<{ title: string; body: string }>(projectPath("data", templateFile));
  const requester = await client.users.fetch(record.requestedBy).catch(() => null);
  if (!requester) return;
  const body = replaceTokens(template.body, record, undefined, undefined, extra);
  await requester.send({ flags: [MessageFlags.IsComponentsV2], components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${replaceTokens(template.title, record, undefined, undefined, extra)}\n${body}`))] }).catch(() => undefined);
}

function replaceTokens(text: string, record: PackageRecord, order?: PackageOrder, receipt?: string, extra: Record<string, string> = {}): string {
  const values: Record<string, string> = {
    title: record.title,
    product: record.product,
    field: record.field,
    price: String(record.price),
    reason: extra.reason ?? "No reason provided.",
    order: receipt ?? order?.receipt ?? "Pending",
    buyer: order?.buyerId ?? "",
    recipient: order?.recipientId ?? "",
    amount: String(order?.amount ?? record.price),
    payment: order?.payment ?? "",
    packer: record.requestedBy,
    packageId: record.id,
    ...extra,
  };
  return text.replace(/\{([a-zA-Z]+)\}/g, (match, key: string) => values[key] ?? match);
}

function createReceipt(store: PackageStore): string {
  const existing = new Set(Object.values(store.orders).map((order) => order.receipt).filter(Boolean));
  let receipt = "";
  do receipt = `RD-${randomBytes(4).toString("hex").toUpperCase()}`;
  while (existing.has(receipt));
  return receipt;
}

function isReviewer(interaction: Interaction): boolean {
  if (!interaction.inGuild() || !interaction.member || !("roles" in interaction.member)) return false;
  const roles = interaction.member.roles;
  return Array.isArray(roles)
    ? reviewRoles.some((id) => roles.includes(id))
    : reviewRoles.some((id) => roles.cache.has(id));
}

async function ephemeralMessage(interaction: Interaction, text: string): Promise<void> {
  if (!interaction.isRepliable()) return;
  if (interaction.deferred && !interaction.replied) await interaction.editReply({ content: text });
  else if (interaction.replied) await interaction.followUp({ content: text, flags: [MessageFlags.Ephemeral] });
  else await interaction.reply({ content: text, flags: [MessageFlags.Ephemeral] });
}

function validSnowflake(value: string): boolean {
  return /^\d{17,20}$/.test(value);
}

function normalizeStore(raw: Partial<PackageStore> | null): PackageStore {
  return { packages: raw?.packages ?? {}, orders: raw?.orders ?? {}, credits: raw?.credits ?? {}, creditHistory: raw?.creditHistory ?? [] };
}

async function loadStore(): Promise<PackageStore> {
  try {
    return normalizeStore(JSON.parse(await readFile(storePath, "utf8")) as Partial<PackageStore>);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return normalizeStore(null);
    throw error;
  }
}

async function getPackage(id: string): Promise<PackageRecord | undefined> {
  return (await loadStore()).packages[id];
}

async function updateStore(updater: (store: PackageStore) => PackageStore): Promise<void> {
  writeQueue = writeQueue.catch(() => undefined).then(async () => {
    const next = updater(await loadStore());
    await writeJson(storePath, next);
  });
  await writeQueue;
}

async function readJson<T>(filePath: string): Promise<T> {
  return JSON.parse(await readFile(filePath, "utf8")) as T;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, filePath);
}

export function buildPackageLogPayload(record: PackageRecord | undefined, order: PackageOrder, delivery: string, loggedAt = Date.now(), holdPayout = false, usernames: Record<string, string> = {}) {
  const credits = order.payment === "credits";
  const net = credits ? order.amount : Math.floor(order.amount * 70 / 100);
  const payout = Math.round(net * 85 / 100);
  const money = (amount: number) => `${amount.toLocaleString("en-US")} R$`;
  const member = (id: string) => {
    const name = usernames[id]?.replace(/([\\*_~`|<>])/g, "\\$1");
    return `${name || `<@${id}>`} (\`${id}\`)`;
  };
  const body = [
    `**Packer:** ${record ? member(record.requestedBy) : "Unknown"}`,
    `**Buyer:** ${member(order.buyerId)}`,
    `**Gift:** ${order.gift ? `Yes — ${member(order.recipientId)}` : "No"}`,
    `**Package:** ${record?.title ?? order.packageId}`,
    `**Field:** ${record?.field ?? "Unknown"}`,
    `**Type:** ${record ? (record.saleType === "multiple" ? "Multiple Sales" : "Singular Sale") : "Unknown"}`,
    `**Package Price:** ${record ? money(record.price) : "Unknown"}`,
    `**Payment Method:** ${credits ? "Credits" : "T-Shirt"}`,
    `**Charged:** ${money(order.amount)}${credits ? " (credits)" : ""}`,
    `**Net Received:** ${money(net)}${credits ? " (credit value)" : ""}`,
    `**Packer Payout (85%):** ${holdPayout ? "On hold — staff reconciliation required" : money(payout)}`,
  ].join("\n");
  const container = new ContainerBuilder().clearAccentColor()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent("## Package Log"))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(body))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# Logged at <t:${Math.floor(loggedAt / 1000)}:F>`));
  if (delivery !== "Sent by DM") {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# Order #${order.receipt ?? order.id} • ${delivery}`));
  }
  return { flags: [MessageFlags.IsComponentsV2] as const, components: [container], allowedMentions: { parse: [] as [] } };
}

async function fetchPackageLogChannel(client: Client) {
  const id = config.packages.logChannel;
  if (!validSnowflake(id)) throw new Error("Package log channel is not configured in src/config.ts.");
  const channel = await client.channels.fetch(id, { force: true });
  if (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== config.guildId) throw new Error(`Package log channel ${id} must be a text channel in the configured server.`);
  const everyone = channel.permissionsFor(channel.guild.roles.everyone);
  if (!everyone || everyone.has(PermissionFlagsBits.ViewChannel)) console.warn(`Package log channel ${id} may be public. Restrict View Channel to staff to keep payout records private.`);
  const bot = channel.guild.members.me ?? await channel.guild.members.fetchMe();
  if (!channel.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) console.warn(`Package log channel ${id}: cached permissions indicate missing View Channel or Send Messages. Discord will authorize the send.`);
  return channel;
}

export async function checkPackageLogChannel(client: Client): Promise<void> {
  const channel = await fetchPackageLogChannel(client);
  console.log(`Package log channel ready: #${channel.name} (${channel.id})`);
}

async function logPackage(client: Client, record: PackageRecord | undefined, order: PackageOrder, delivery: string, holdPayout = false): Promise<void> {
  if (order.saleLogMessageId) return;
  const channel = await fetchPackageLogChannel(client);
  const usernames: Record<string, string> = {};
  for (const id of new Set([record?.requestedBy, order.buyerId, order.gift ? order.recipientId : undefined])) {
    if (!id) continue;
    const user = await client.users.fetch(id).catch(() => undefined);
    if (user?.username) usernames[id] = user.username;
  }
  const message = await channel.send({ ...buildPackageLogPayload(record, order, delivery, Date.now(), holdPayout, usernames), nonce: order.id.slice(0, 25), enforceNonce: true });
  order.saleLogMessageId = message.id;
  order.saleLogPending = false;
  await updateStore(current => {
    const saved = current.orders[order.id];
    if (saved) current.orders[order.id] = { ...saved, saleLogMessageId: message.id, saleLogPending: false };
    return current;
  });
  console.log(`Package log sent: ${order.receipt ?? order.id} -> ${channel.id}/${message.id}`);
}

const supporterMessages = [
  (buyer: string, title: string) => `A big thank you to ${buyer} for purchasing **${title}**! Your support helps us keep Reimagined Designs growing. We hope you enjoy your package!`,
  (buyer: string, title: string) => `Thank you to ${buyer} for picking up **${title}**! We appreciate your support for our designers and the community. Enjoy your purchase!`,
  (buyer: string, title: string) => `Shoutout to ${buyer} for purchasing **${title}**! Every purchase helps support the work our team puts into Reimagined Designs.`,
  (buyer: string, title: string) => `${buyer} just purchased **${title}**! Thanks for supporting our team and choosing Reimagined Designs. We hope you enjoy it!`,
  (buyer: string, title: string) => `We appreciate ${buyer} for purchasing **${title}**! Thank you for supporting our designers and helping us bring more designs to the community.`,
];

function notificationTitle(title: string): string {
  return title.replace(/\s+/g, " ").trim().replace(/([\\*_~`|<>])/g, "\\$1");
}

export function buildPackerSoldPayload(record: PackageRecord) {
  const container = new ContainerBuilder().clearAccentColor().addTextDisplayComponents(
    new TextDisplayBuilder().setContent("## Your package has been sold!"),
    new TextDisplayBuilder().setContent(`Your package **${notificationTitle(record.title)}** has been sold! Congratulations on your sale, and thank you for your contributions to ${config.brand.name}.`),
  );
  return { flags: [MessageFlags.IsComponentsV2] as const, components: [container], allowedMentions: { parse: [] as [] } };
}

export function buildSupporterPayload(record: PackageRecord, order: PackageOrder, celebration?: AppEmoji) {
  const variant = supporterMessages[order.supporterVariant ?? 0] ?? supporterMessages[0];
  const container = new ContainerBuilder().clearAccentColor().addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`## ${emojiMention(celebration) || "🎉"} Thank you for your purchase!`),
    new TextDisplayBuilder().setContent(variant(`<@${order.buyerId}>`, notificationTitle(record.title))),
  );
  return { flags: [MessageFlags.IsComponentsV2] as const, components: [container], allowedMentions: { parse: [] as [] } };
}

async function saveSaleNotification(order: PackageOrder, change: Pick<PackageOrder, "packerNotice" | "supporterNotice">): Promise<void> {
  await updateStore(current => {
    const saved = current.orders[order.id];
    if (saved) current.orders[order.id] = { ...saved, ...change };
    return current;
  });
  Object.assign(order, change);
}

async function sendSaleNotifications(client: Client, record: PackageRecord, order: PackageOrder): Promise<void> {
  if (order.saleLogHoldPayout || !["delivered", "delivery-pending"].includes(order.status)) return;
  if (order.packerNotice === "pending") {
    try {
      const packer = await client.users.fetch(record.requestedBy);
      await packer.send({ ...buildPackerSoldPayload(record), nonce: `packer-${order.id}`.slice(0, 25), enforceNonce: true });
      await saveSaleNotification(order, { packerNotice: "sent" });
      console.log(`Package sold DM sent: ${order.receipt ?? order.id} -> ${record.requestedBy}`);
    } catch (error) {
      if (Number((error as { code?: number | string })?.code) === 50007) {
        await saveSaleNotification(order, { packerNotice: "unavailable" }).catch(console.error);
      }
      console.error(`Package sold DM failed (${order.receipt ?? order.id}):`, error instanceof Error ? error.message : error);
    }
  }
  if (order.supporterNotice === "pending") {
    try {
      const channel = await client.channels.fetch(config.channels.supporters, { force: true });
      if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) || channel.guildId !== config.guildId) {
        throw new Error(`Supporters channel ${config.channels.supporters} is unavailable.`);
      }
      const celebration = channel.guild.emojis.cache.find(emoji => emoji.name === "celebration" && emoji.available !== false);
      await channel.send({ ...buildSupporterPayload(record, order, celebration ? { id: celebration.id, name: "celebration" } : undefined), nonce: `supporter-${order.id}`.slice(0, 25), enforceNonce: true });
      await saveSaleNotification(order, { supporterNotice: "sent" });
      console.log(`Supporter message sent: ${order.receipt ?? order.id} -> ${channel.id}`);
    } catch (error) {
      console.error(`Supporter message pending (${order.receipt ?? order.id}):`, error instanceof Error ? error.message : error);
    }
  }
}

async function checkOrderSale(order: PackageOrder, store: PackageStore): Promise<string | undefined> {
  if (!order.assetId || !order.robloxId || !order.expiresAt) return;
  return findSale({ assetId: order.assetId, robloxId: order.robloxId, amount: order.amount, start: order.createdAt, end: order.closedAt ?? order.expiresAt, used: new Set(Object.values(store.orders).flatMap(item => item.transactionId ? [item.transactionId] : [])) });
}

async function retireShirt(order: PackageOrder): Promise<void> {
  if (!order.assetId || order.shirtClosed) return;
  await closeShirt(order.assetId);
  order.shirtClosed = true;
  order.closedAt = new Date().toISOString();
  await updateStore(current => { current.orders[order.id] = order; return current; });
}

// Keep closed, unpaid shirts reserved for 24 hours to allow delayed sales to appear.
const salesGraceMs = 24 * 60 * 60 * 1000;

export function startPackageMaintenance(client: Client): void {
  const sweep = async () => {
    if (packageBusy) return;
    packageBusy = true;
    try {
      const store = await loadStore();
      for (const order of Object.values(store.orders)) {
        if (order.saleLogPending && !order.saleLogMessageId && ["delivered", "delivery-pending"].includes(order.status)) {
          const record = await getPackage(order.packageId);
          await logPackage(client, record, order, order.saleLogDelivery ?? (order.status === "delivered" ? "Sent by DM" : "Pending — support ticket required"), order.saleLogHoldPayout).catch(error => console.error(`Package log pending (${order.receipt ?? order.id}):`, error instanceof Error ? error.message : error));
        }
        if ((order.packerNotice === "pending" || order.supporterNotice === "pending") && ["delivered", "delivery-pending"].includes(order.status)) {
          const record = await getPackage(order.packageId);
          if (record) await sendSaleNotifications(client, record, order);
        }
        if (!order.assetId || order.payment !== "roblox") continue;
        const unpaid = ["preparing", "awaiting-payment", "retired"].includes(order.status);
        if (unpaid && order.status !== "retired" && Date.parse(order.expiresAt ?? "") > Date.now()) continue;
        if (!unpaid && !["delivered", "delivery-pending", "paid", "sending", "cancelled"].includes(order.status)) continue;
        try {
          await retireShirt(order);
          if (!unpaid || !order.closedAt || Date.now() - Date.parse(order.closedAt) < salesGraceMs) continue;
          const sale = await checkOrderSale(order, await loadStore());
          if (sale) {
            order.transactionId = sale;
            order.status = "paid";
            await updateStore(current => { current.orders[order.id] = order; return current; });
            const record = await getPackage(order.packageId);
            if (record?.status === "approved") {
              await deliverOrder(client, order);
            } else {
              // A late payment on an already-sold listing must be resolved by staff, not delivered twice.
              order.receipt ??= createReceipt(await loadStore());
              order.status = "delivery-pending";
              order.saleLogPending = true;
              order.saleLogDelivery = "Late payment — staff reconciliation required";
              order.saleLogHoldPayout = true;
              await updateStore(current => { current.orders[order.id] = order; return current; });
              await logPackage(client, record, order, "Late payment — staff reconciliation required", true).catch(console.error);
            }
          } else {
            order.status = "cancelled";
            await updateStore(current => { current.orders[order.id] = order; return current; });
            console.log(`Expired package checkout released: ${order.id}`);
          }
        } catch (error) { console.error("Payment shirt maintenance:", order.id, error); }
      }
    } finally { packageBusy = false; }
  };
  const timer = setInterval(() => void sweep().catch(console.error), 60000);
  timer.unref();
  void sweep().catch(console.error);
}

function applyCreditChange(store: PackageStore, userId: string, actorId: string, kind: CreditEntry["kind"], amount: number, reference?: string): CreditEntry {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Credit amount must be a positive whole number.");
  const before = store.credits[userId] ?? 0;
  const after = before + (kind === "add" || kind === "refund" ? amount : -amount);
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("Insufficient credits or invalid balance.");
  const entry: CreditEntry = { id: randomBytes(12).toString("hex"), userId, actorId, kind, amount, before, after, createdAt: new Date().toISOString(), reference };
  store.credits[userId] = after;
  store.creditHistory.push(entry);
  return entry;
}

export async function getCreditAccount(userId: string) {
  const store = await loadStore();
  const history = store.creditHistory.filter(entry => entry.userId === userId);
  // Include old completed credit purchases from before the ledger existed, without counting new ones twice.
  const recorded = new Set(history.filter(entry => entry.kind === "purchase").map(entry => entry.reference));
  const legacyOrders = Object.values(store.orders).filter(order => order.buyerId === userId && order.payment === "credits" && order.status === "delivered" && !recorded.has(order.id));
  const past = history.reduce((total, entry) => total + (entry.kind === "purchase" ? entry.amount : entry.kind === "refund" ? -entry.amount : 0), 0) + legacyOrders.reduce((total, order) => total + order.amount, 0);
  return { balance: store.credits[userId] ?? 0, past, history, legacyOrders };
}

export async function changeCredits(client: Client, userId: string, actorId: string, kind: CreditEntry["kind"], amount: number, reference?: string): Promise<CreditEntry> {
  let entry!: CreditEntry;
  await updateStore(store => {
    entry = applyCreditChange(store, userId, actorId, kind, amount, reference);
    return store;
  });
  await logCredit(client, entry).catch(console.error);
  return entry;
}

async function logCredit(client: Client, entry: CreditEntry): Promise<void> {
  const id = config.commands.creditLogChannel;
  if (!validSnowflake(id)) return;
  const channel = await client.channels.fetch(id);
  if (channel?.type !== ChannelType.GuildText || channel.guildId !== config.guildId || channel.permissionsFor(channel.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)) throw new Error("Credit log channel must be a private text channel in the configured guild.");
  const body = `## Credit ${entry.kind[0].toUpperCase()}${entry.kind.slice(1)}\n**User:** <@${entry.userId}>\n**Processed by:** <@${entry.actorId}>\n**Initial amount:** ${entry.before}R$\n**Amount:** ${entry.amount}R$\n**Final amount:** ${entry.after}R$${entry.reference ? `\n**Reference:** ${entry.reference}` : ""}`;
  await channel.send({ flags: [MessageFlags.IsComponentsV2], components: [new ContainerBuilder().clearAccentColor().addTextDisplayComponents(new TextDisplayBuilder().setContent(body))], allowedMentions: { parse: [] } });
}
