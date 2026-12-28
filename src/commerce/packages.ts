/**
 * Purpose: Runs package listing, checkout, credits, delivery, and maintenance workflows.
 * Edit: Edit one workflow at a time; preserve store transitions and payment idempotency.
 * Stability: High: payments, balances, files, and customer delivery.
 * Data: data/packages.json, data/package-files/, and four package message JSON files.
 * Debug: Enable DEBUG_SCOPES=package; follow orderId from reservation through sale and delivery.
 */
import { randomBytes, randomInt } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  rm,
  writeFile,
  rename,
} from "node:fs/promises";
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
  type Interaction,
  type Message,
  type ModalSubmitInteraction,
} from "discord.js";
import { config } from "../core/config.js";
import { emojiMention, type AppEmoji } from "../core/emojis.js";
import {
  createVerificationSession,
  getVerificationSession,
} from "../integrations/dock.js";
import {
  chargedPrice,
  closeShirt,
  dockLinkedRobloxId,
  findSale,
  linkedRobloxId,
  minimumPackagePrice,
  robloxUsername,
  shirtId,
  updateShirtPrice,
} from "./roblox.js";
import { hasExternalDataDirectory, projectPath } from "../core/state.js";
import { debugEvent, errorCode } from "../core/debug.js";
import { ephemeralContainerEdit } from "../core/ui.js";
import {
  reservedOrderShirtIds,
  usedOrderTransactionIds,
} from "./orderStore.js";
import { freeRotationShirts, withShirtReservation } from "./paymentPool.js";

type PackageField = keyof typeof config.packages.listingChannels;
type PackageStatus = "pending" | "approved" | "denied" | "sold";
type PackageFile = {
  name: string;
  path: string;
  contentType: string;
  size: number;
};

// Marketplace listing and review data persisted in data/packages.json.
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

// Checkout state; status transitions control payment reconciliation and delivery.
// `preparing` is saved before changing Roblox so a failed API call can be retried.
// `awaiting-payment` holds one shirt for an hour. `retired` holds an old shirt
// during the late-sale grace period. `paid` must have a unique transaction ID.
// `sending` prevents duplicate file sends; `delivery-pending` needs staff help.
// Keep these states and the maintenance sweep in sync when editing checkout.
type PackageOrder = {
  id: string;
  packageId: string;
  buyerId: string;
  recipientId: string;
  gift: boolean;
  payment: "credits" | "roblox-manual" | "roblox";
  status:
    | "pending-review"
    | "delivered"
    | "delivery-pending"
    | "cancelled"
    | "awaiting-payment"
    | "paid"
    | "sending"
    | "preparing"
    | "retired";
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

// Append-only credit history entry used for balance audits.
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

// Persistent store for packages, orders, balances, and credit history.
// A store edit must keep order and ledger changes in one updateStore call so a
// restart cannot leave a paid order without its credit or receipt record.
type PackageStore = {
  packages: Record<string, PackageRecord>;
  orders: Record<string, PackageOrder>;
  credits: Record<string, number>;
  creditHistory: CreditEntry[];
};

type RequestPanel = {
  title: string;
  body: string;
  buttonLabel: string;
  messageId?: string;
};
type FirstStep = {
  field: PackageField;
  product: string;
  title: string;
  customizable: boolean;
};
type PurchaseSession = {
  packageId: string;
  key: string;
  kind?: "personal" | "gift";
  recipientId?: string;
  orderId?: string;
  accountRobloxId?: string;
  confirmedRobloxId?: string;
  dockSessionId?: string;
  dockVerifyUrl?: string;
};

// Runtime JSON is outside src so source moves do not move customer records.
const storePath = projectPath("data", "packages.json");
const panelPath = projectPath("data", "packageRequestMessage.json");
// Seed editable message files when a fresh deployment has no package data yet.
// Edit the files in data/ for live copy. Edit these defaults for new deployments;
// startup only writes missing files and preserves existing operator edits.
const defaultPackageMessages: Record<string, Record<string, string>> = {
  "packageRequestMessage.json": {
    title: "Submit a Package",
    body: "Have a finished product to sell? Submit its details and files for management review. Approved packages will appear in the marketplace.",
    buttonLabel: "Submit Package",
  },
  "packageApproveMessage.json": {
    title: "Package Approved",
    body: "Your package **{title}** was approved and posted in the **{field}** marketplace.",
  },
  "packageDenialMessage.json": {
    title: "Package Denied",
    body: "Your package **{title}** was denied. **Reason:** {reason}",
  },
  "packageDeliveryMessage.json": {
    title: "Package Delivered: {title}",
    body: "Your purchase of **{title}** is complete. The package files are attached below. Keep this message and your receipt for support.",
    footer: "Order #: {order}",
  },
};
// Conservative bot upload limit; larger packages require private external storage.
const maxUploadBytes = 24 * 1024 * 1024;
const maxFileBytes = 10 * 1024 * 1024;
const fields = ["Liveries", "Clothing", "Development", "Branding"] as const;
const reviewRoles = [
  config.roles.executive,
  config.roles.coExecutive,
  config.roles.executivesBoard,
];
// These short-lived forms are in memory; saved orders and credits are on disk.
const firstSteps = new Map<string, FirstStep>();
const purchases = new Map<string, PurchaseSession>();
let writeQueue = Promise.resolve();
let packageBusy = false;

// ── Package panel and interaction routing ────────────────────────────────────
/** Detect package buttons, menus, and forms by their component ID. */
export function isPackageInteraction(interaction: Interaction): boolean {
  if (
    interaction.isButton() ||
    interaction.isAnySelectMenu() ||
    interaction.isModalSubmit()
  ) {
    return interaction.customId.startsWith("pkg:");
  }
  return false;
}

/** Refresh or post the saved package request panel. */
export async function publishPackageRequestPanel(
  client: Client,
): Promise<void> {
  const storage = await inspectPackageStorage();
  console.log(
    `Package storage: ${storage.directory}; ${storage.approved} approved, ${storage.sold} sold, ${storage.pending} pending, ${storage.orders} orders; ${storage.missingFiles} listings with missing files.`,
  );
  if (!storage.exists)
    console.warn(
      "Package store does not exist on this host. Old listing buttons cannot be recovered without the saved records and private files.",
    );
  if (storage.missingFiles)
    console.warn(
      "Restore missing package files before selling affected listings.",
    );
  // Restore every editable package message file before accepting new submissions.
  for (const name of Object.keys(defaultPackageMessages)) {
    await readJson(projectPath("data", name));
  }
  const channel = await client.channels
    .fetch(config.packages.requestPanelChannel)
    .catch(() => null);
  if (
    !channel ||
    channel.type !== ChannelType.GuildText ||
    channel.guildId !== config.guildId
  ) {
    console.warn(
      "Package request panel not posted: configured panel channel is unavailable.",
    );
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
    const saved = await channel.messages
      .fetch(panel.messageId)
      .catch(() => null);
    message = saved
      ? await saved.edit({
          flags: [MessageFlags.IsComponentsV2],
          components: [container],
        })
      : await channel.send({
          flags: [MessageFlags.IsComponentsV2],
          components: [container],
        });
  } else {
    message = await channel.send({
      flags: [MessageFlags.IsComponentsV2],
      components: [container],
    });
  }

  await writeJson(panelPath, { ...panel, messageId: message.id });
}

/** Serialize package actions and dispatch the current interaction. */
export async function handlePackageInteraction(
  interaction: Interaction,
): Promise<void> {
  if (!interaction.inGuild() || interaction.guildId !== config.guildId) return;
  // The store is file-backed; process one package action at a time.
  if (packageBusy) {
    debugEvent("package", "interaction_busy", {
      interactionId: interaction.id,
      userId: interaction.user.id,
    });
    return ephemeralMessage(
      interaction,
      "Another package action is processing. Please try again shortly.",
    );
  }
  packageBusy = true;
  const started = Date.now();
  debugEvent("package", "interaction_started", {
    interactionId: interaction.id,
    userId: interaction.user.id,
    phase:
      "customId" in interaction
        ? interaction.customId.split(":")[1]
        : "unknown",
  });
  try {
    await routePackageInteraction(interaction);
  } finally {
    packageBusy = false;
    debugEvent("package", "interaction_finished", {
      interactionId: interaction.id,
      durationMs: Date.now() - started,
    });
  }
}

/** Dispatch a package button or form to its specific handler. */
async function routePackageInteraction(
  interaction: Interaction,
): Promise<void> {
  if (interaction.isModalSubmit()) {
    await handlePackageModal(interaction);
    return;
  }
  if (interaction.isButton()) await handlePackageButton(interaction);
}

/** Route package request, review, checkout, and delivery buttons. */
async function handlePackageButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const [scope, action, id] = interaction.customId.split(":");
  if (scope !== "pkg") return;

  if (action === "request") {
    await interaction.showModal(buildRequestModal());
    return;
  }
  if (action === "continue") {
    const step = firstSteps.get(`${interaction.user.id}:${id}`);
    if (!step) {
      await interaction.reply({
        content: "That package form expired. Please start again.",
        flags: [MessageFlags.Ephemeral],
      });
      return;
    }
    await interaction.showModal(buildDetailsModal(id!));
    return;
  }
  if (action === "accept" || action === "deny") {
    if (action === "accept")
      await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
    const record = await getPackage(id!);
    if (!record || record.status !== "pending") {
      await ephemeralMessage(
        interaction,
        "This package is no longer awaiting review.",
      );
      return;
    }
    if (!isReviewer(interaction)) {
      await ephemeralMessage(
        interaction,
        "Only package management can review submissions.",
      );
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
    if (!record) {
      console.warn(
        `Package listing ${id} is missing from the saved package store. Check the runtime data directory or a verified backup.`,
      );
      await ephemeralMessage(
        interaction,
        "This package's saved listing could not be found. Please contact management so they can restore it.",
      );
      return;
    }
    if (record.status !== "approved" && record.status !== "sold") {
      await ephemeralMessage(
        interaction,
        "This package is not available for purchase.",
      );
      return;
    }
    if (record.saleType === "singular" && record.status === "sold") {
      await ephemeralMessage(
        interaction,
        "This singular-sale package has already been sold.",
      );
      return;
    }
    if (record.price < minimumPackagePrice) {
      await ephemeralMessage(
        interaction,
        `This package's price is below the ${minimumPackagePrice} Robux minimum. Ask management to update its listing.`,
      );
      return;
    }
    if (!(await packageFilesAvailable(record))) {
      console.warn(
        `Package ${record.id} has missing private delivery or showcase files.`,
      );
      await ephemeralMessage(
        interaction,
        "This package's files are temporarily unavailable. Please contact management before paying.",
      );
      return;
    }
    const key = randomBytes(6).toString("hex");
    const session: PurchaseSession = { packageId: record.id, key };
    purchases.set(interaction.user.id, session);
    // Confirm the buyer's current Dock link before collecting recipient or payment details.
    await promptRobloxAccount(interaction, session);
    return;
  }
  if (["account-yes", "account-no", "account-check"].includes(action ?? "")) {
    const session = purchases.get(interaction.user.id);
    if (!session || session.key !== id)
      return ephemeralMessage(
        interaction,
        "This checkout is no longer active. Click Purchase again.",
      );
    if (action === "account-yes") {
      if (!session.accountRobloxId)
        return ephemeralMessage(
          interaction,
          "Verify a Roblox account before continuing.",
        );
      session.confirmedRobloxId = session.accountRobloxId;
      const record = await getPackage(session.packageId);
      if (!record || record.status !== "approved")
        return ephemeralMessage(
          interaction,
          "This package is no longer available.",
        );
      await showRecipientForm(interaction, session.key);
    } else if (action === "account-no") {
      await beginPackageVerification(interaction, session);
    } else {
      await checkPackageVerification(interaction, session);
    }
    return;
  }
  if (
    id &&
    ["method-roblox", "shirt-new", "paid", "back"].includes(action ?? "") &&
    purchases.get(interaction.user.id)?.key !== id
  ) {
    const saved = Object.values((await loadStore()).orders).find(
      (order) =>
        order.checkoutKey === id &&
        order.buyerId === interaction.user.id &&
        ["awaiting-payment", "paid"].includes(order.status),
    );
    if (saved)
      purchases.set(interaction.user.id, {
        packageId: saved.packageId,
        key: id,
        kind: saved.gift ? "gift" : "personal",
        recipientId: saved.recipientId,
        orderId: saved.id,
        confirmedRobloxId: saved.robloxId,
      });
  }
  if (
    [
      "method-roblox",
      "shirt-new",
      "method-stripe",
      "method-credits",
      "paid",
      "back",
    ].includes(action ?? "") &&
    purchases.get(interaction.user.id)?.key !== id
  ) {
    return ephemeralMessage(
      interaction,
      "This checkout is no longer active. Open the current checkout.",
    );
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
    await ephemeralMessage(
      interaction,
      "Stripe is reserved for the future; checkout is not connected yet.",
    );
    return;
  }
  if (action === "method-credits") {
    const session = purchases.get(interaction.user.id);
    if (!session) {
      await ephemeralMessage(
        interaction,
        "Your purchase session expired. Start again from the package listing.",
      );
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
    else
      await ephemeralMessage(
        interaction,
        "Your purchase session expired. Start again from the package listing.",
      );
    return;
  }
  if (action === "pay-confirm" || action === "pay-reject") {
    await reviewManualPayment(interaction, id!, action === "pay-confirm");
    return;
  }
  if (action === "ticket") {
    await ephemeralMessage(
      interaction,
      "Customization support is opened after a customizable package is purchased.",
    );
  }
}

// ── Dock account confirmation ─────────────────────────────────────────────────
/** Ask the buyer to confirm the Roblox account currently linked by Dock. */
async function promptRobloxAccount(
  interaction: ButtonInteraction,
  session: PurchaseSession,
): Promise<void> {
  await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
  await renderRobloxAccountPrompt(interaction, session);
}

/** Refresh the displayed username from Dock before showing Yes and No. */
async function renderRobloxAccountPrompt(
  interaction: ButtonInteraction,
  session: PurchaseSession,
): Promise<void> {
  const accountId = await dockLinkedRobloxId(interaction.user.id);
  session.accountRobloxId = accountId;
  session.confirmedRobloxId = undefined;
  if (!accountId) {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Confirm Roblox Account",
        body: "No Roblox account is linked to your Discord account in Dock. Verify one before purchasing this package.",
        buttons: [
          new ButtonBuilder()
            .setCustomId(`pkg:account-no:${session.key}`)
            .setLabel("Verify with Dock")
            .setStyle(ButtonStyle.Primary),
        ],
      }),
    );
    return;
  }
  const username = await robloxUsername(accountId);
  await interaction.editReply(
    ephemeralContainerEdit({
      title: "Confirm Roblox Account",
      body: `Is your Roblox account still **${username ?? accountId}**?\n-# Roblox ID: ${accountId}`,
      buttons: [
        new ButtonBuilder()
          .setCustomId(`pkg:account-yes:${session.key}`)
          .setLabel("Yes")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`pkg:account-no:${session.key}`)
          .setLabel("No, change account")
          .setStyle(ButtonStyle.Secondary),
      ],
    }),
  );
}

/** Start a Dock session when the buyer says the displayed Roblox account is wrong. */
async function beginPackageVerification(
  interaction: ButtonInteraction,
  session: PurchaseSession,
): Promise<void> {
  await interaction.deferUpdate();
  const pid = process.env.DOCK_PID;
  if (!pid)
    throw new Error(
      "Dock verification is not configured. Contact management before purchasing.",
    );
  session.accountRobloxId = undefined;
  session.confirmedRobloxId = undefined;
  const dockSession = await createVerificationSession({
    pid,
    clientId: interaction.user.id,
    guildId: config.guildId,
    idempotencyKey: `rd-package-${interaction.user.id}-${session.key}-${Date.now()}`,
  });
  session.dockSessionId = dockSession.id;
  session.dockVerifyUrl = dockSession.verifyUrl;
  await interaction.editReply(
    ephemeralContainerEdit({
      title: "Verify Roblox Account",
      body: "Open Dock and verify the Roblox account you want to use. Then return here and click **I've Verified**. The Dock link expires in 5 minutes.",
      buttons: [
        new ButtonBuilder()
          .setLabel("Open Dock Verification")
          .setStyle(ButtonStyle.Link)
          .setURL(dockSession.verifyUrl),
        new ButtonBuilder()
          .setCustomId(`pkg:account-check:${session.key}`)
          .setLabel("I've Verified")
          .setStyle(ButtonStyle.Primary),
      ],
    }),
  );
}

/** Check Dock's completed result before allowing the buyer to confirm a new account. */
async function checkPackageVerification(
  interaction: ButtonInteraction,
  session: PurchaseSession,
): Promise<void> {
  await interaction.deferUpdate();
  if (!session.dockSessionId) {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Verify Roblox Account",
        body: "Start Dock verification again.",
        buttons: [
          new ButtonBuilder()
            .setCustomId(`pkg:account-no:${session.key}`)
            .setLabel("Verify with Dock")
            .setStyle(ButtonStyle.Primary),
        ],
      }),
    );
    return;
  }
  const result = await getVerificationSession(session.dockSessionId, 0);
  if (result.status === "pending") {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Verify Roblox Account",
        body: "Dock has not finished verification yet. Complete it in the browser, then check again.",
        buttons: [
          new ButtonBuilder()
            .setLabel("Open Dock Verification")
            .setStyle(ButtonStyle.Link)
            .setURL(session.dockVerifyUrl ?? result.verifyUrl),
          new ButtonBuilder()
            .setCustomId(`pkg:account-check:${session.key}`)
            .setLabel("Check Again")
            .setStyle(ButtonStyle.Primary),
        ],
      }),
    );
    return;
  }
  if (result.status !== "completed" || !result.result?.robloxId) {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Verify Roblox Account",
        body: "That Dock session expired or did not finish. Start verification again.",
        buttons: [
          new ButtonBuilder()
            .setCustomId(`pkg:account-no:${session.key}`)
            .setLabel("Verify with Dock")
            .setStyle(ButtonStyle.Primary),
        ],
      }),
    );
    return;
  }
  if (
    result.result.discordId &&
    result.result.discordId !== interaction.user.id
  )
    throw new Error(
      "That Dock verification belongs to a different Discord account.",
    );
  // A completed session alone is insufficient; Dock's current link must match its result.
  if (
    (await dockLinkedRobloxId(interaction.user.id)) !==
    String(result.result.robloxId)
  ) {
    await interaction.editReply(
      ephemeralContainerEdit({
        title: "Verify Roblox Account",
        body: "Dock has not updated your linked account yet. Check again shortly.",
        buttons: [
          new ButtonBuilder()
            .setCustomId(`pkg:account-check:${session.key}`)
            .setLabel("Check Again")
            .setStyle(ButtonStyle.Primary),
        ],
      }),
    );
    return;
  }
  session.dockSessionId = undefined;
  session.dockVerifyUrl = undefined;
  await renderRobloxAccountPrompt(interaction, session);
}

/** Save data submitted through package request and checkout forms. */
async function handlePackageModal(
  interaction: ModalSubmitInteraction,
): Promise<void> {
  const [scope, action, id] = interaction.customId.split(":");
  if (scope !== "pkg") return;

  if (action === "purchase-form") {
    const session = purchases.get(interaction.user.id);
    if (!session || session.key !== id || !session.confirmedRobloxId)
      return ephemeralMessage(
        interaction,
        "Confirm your Roblox account before continuing.",
      );
    const kind = interaction.fields.getStringSelectValues("recipient")[0];
    const gift = interaction.fields.getSelectedUsers("gift", false)?.first();
    if (kind !== "personal" && kind !== "gift")
      return ephemeralMessage(interaction, "Select a recipient type.");
    if (
      kind === "gift" &&
      (!gift ||
        gift.bot ||
        !interaction.fields.getSelectedMembers("gift")?.has(gift.id))
    )
      return ephemeralMessage(
        interaction,
        "Select a valid server member for the gift.",
      );
    session.kind = kind;
    session.recipientId = kind === "personal" ? interaction.user.id : gift!.id;
    await showPaymentMethods(interaction, session);
    return;
  }

  if (action === "request-form") {
    const field = interaction.fields.getStringSelectValues(
      "field",
    )[0] as PackageField;
    const customizable =
      interaction.fields.getStringSelectValues("customizable")[0] === "yes";
    const step: FirstStep = {
      field,
      product: interaction.fields.getTextInputValue("product").trim(),
      title: interaction.fields.getTextInputValue("title").trim(),
      customizable,
    };
    if (!fields.includes(field) || !step.product || !step.title) {
      await ephemeralMessage(
        interaction,
        "Complete every required field and try again.",
      );
      return;
    }
    const key = randomBytes(5).toString("hex");
    firstSteps.set(`${interaction.user.id}:${key}`, step);
    await interaction.reply({
      flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2],
      components: [
        new ContainerBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              "## Package submission\nYour first step is saved. Continue to add the description, price, sale type, showcase files, and delivery files.",
            ),
          )
          .addActionRowComponents(
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setCustomId(`pkg:continue:${key}`)
                .setLabel("Continue")
                .setStyle(ButtonStyle.Primary),
            ),
          ),
      ],
    });
    return;
  }

  if (action === "details-form") {
    const step = firstSteps.get(`${interaction.user.id}:${id}`);
    if (!step) {
      await ephemeralMessage(
        interaction,
        "That package form expired. Please start again.",
      );
      return;
    }
    const priceText = interaction.fields.getTextInputValue("price").trim();
    const price = Number(priceText);
    const saleType = interaction.fields.getStringSelectValues("sale-type")[0];
    const showcase = interaction.fields.getUploadedFiles(
      "showcase-files",
      true,
    );
    const delivery = interaction.fields.getUploadedFiles(
      "delivery-files",
      true,
    );
    if (
      !Number.isSafeInteger(price) ||
      price > 1000000 ||
      price < minimumPackagePrice ||
      (saleType !== "singular" && saleType !== "multiple")
    ) {
      await ephemeralMessage(
        interaction,
        `Price must be a whole number between ${minimumPackagePrice} and 1,000,000 Robux, and choose a sale type.`,
      );
      return;
    }
    if (
      [...showcase.values(), ...delivery.values()].some(
        (file) => file.size > maxFileBytes,
      ) ||
      [...showcase.values(), ...delivery.values()].reduce(
        (total, file) => total + file.size,
        0,
      ) > maxUploadBytes
    )
      return ephemeralMessage(
        interaction,
        "For reliable Discord delivery, each file must be at most 10 MB and all files together at most 24 MB.",
      );
    if (
      showcase.size + delivery.size > 20 ||
      showcase.size === 0 ||
      delivery.size === 0
    ) {
      await ephemeralMessage(
        interaction,
        "Add at least one showcase file and one delivery file (up to 10 of each).",
      );
      return;
    }
    if (!validSnowflake(config.packages.reviewChannel)) {
      await ephemeralMessage(
        interaction,
        "Package review is not configured yet. Ask management to set packages.reviewChannel in src/config.ts.",
      );
      return;
    }
    await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
    const reviewChannel = await interaction.client.channels
      .fetch(config.packages.reviewChannel)
      .catch(() => null);
    if (
      !reviewChannel ||
      reviewChannel.type !== ChannelType.GuildText ||
      reviewChannel.guildId !== config.guildId ||
      reviewChannel
        .permissionsFor(reviewChannel.guild.roles.everyone)
        ?.has(PermissionFlagsBits.ViewChannel)
    ) {
      await ephemeralMessage(
        interaction,
        "The configured package review channel is unavailable. Please contact management.",
      );
      return;
    }

    const packageId = randomBytes(7).toString("hex");
    const packageDir = projectPath("data", "package-files", packageId);
    const posted: Message[] = [];
    let saved = false;
    try {
      const showcaseFiles = await persistUploads(
        showcase.values(),
        packageDir,
        "showcase",
      );
      const deliveryFiles = await persistUploads(
        delivery.values(),
        packageDir,
        "delivery",
      );
      const record: PackageRecord = {
        id: packageId,
        ...step,
        description: interaction.fields.getTextInputValue("description").trim(),
        price,
        saleType,
        showcaseFiles,
        deliveryFiles,
        requestedBy: interaction.user.id,
        status: "pending",
        createdAt: new Date().toISOString(),
      };
      const reviewMessage = await reviewChannel.send(
        buildReviewPayload(record),
      );
      posted.push(reviewMessage);
      if (record.showcaseFiles.length + record.deliveryFiles.length > 10) {
        posted.push(
          await reviewChannel.send(buildPrivateReviewPayload(record)),
        );
      }
      record.reviewMessageId = reviewMessage.id;
      await updateStore((store) => ({
        ...store,
        packages: { ...store.packages, [record.id]: record },
      }));
      saved = true;
      firstSteps.delete(`${interaction.user.id}:${id}`);
      await interaction.editReply(
        "Your package was submitted for management review.",
      );
    } catch (error) {
      if (!saved) {
        await Promise.all(
          posted.map((message) => message.delete().catch(() => undefined)),
        );
        await rm(packageDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      throw error;
    }
    return;
  }

  if (action === "deny-form") {
    const record = await getPackage(id!);
    if (!record || record.status !== "pending" || !isReviewer(interaction)) {
      await ephemeralMessage(
        interaction,
        "This package cannot be denied by this account.",
      );
      return;
    }
    const reason = interaction.fields.getTextInputValue("reason").trim();
    if (!reason) {
      await ephemeralMessage(interaction, "A denial reason is required.");
      return;
    }
    record.status = "denied";
    await updateStore((store) => ({
      ...store,
      packages: { ...store.packages, [record.id]: record },
    }));
    await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
    await interaction.message
      ?.edit({
        components: [
          buildReviewPayload(record).components![0] as ContainerBuilder,
        ],
      })
      .catch(() => undefined);
    await notifyRequester(
      interaction.client,
      record,
      "packageDenialMessage.json",
      { reason },
    );
    await interaction.editReply(
      "Package denied and the requester was notified.",
    );
  }
}

// ── Review and publish submitted packages ────────────────────────────────────
/** Approve a reviewed package and publish its listing. */
async function approvePackage(
  interaction: ButtonInteraction,
  record: PackageRecord,
): Promise<void> {
  const targetId = config.packages.listingChannels[record.field];
  if (!validSnowflake(targetId)) {
    await interaction.editReply(
      `Set the ${record.field} listing channel in src/config.ts before approving this request.`,
    );
    return;
  }
  let channel;
  try {
    channel = await interaction.client.channels.fetch(targetId, {
      force: true,
    });
  } catch (error) {
    const code = (error as { code?: number | string }).code;
    console.error(
      `Listing channel ${targetId}: ${code ?? "unknown"}`,
      error instanceof Error ? error.message : "Fetch failed",
    );
    await interaction.editReply(
      `Cannot access the ${record.field} listing channel (<#${targetId}>). Discord error ${code ?? "unknown"}. Check its ID and the bot's View Channel permission.`,
    );
    return;
  }
  if (
    !channel ||
    !("guildId" in channel) ||
    channel.guildId !== config.guildId
  ) {
    await interaction.editReply(
      `The ${record.field} listing channel (${targetId}) cannot be accessed in this server. Check the ID and View Channel permission.`,
    );
    return;
  }
  try {
    // A package created on a different host may have metadata but not its uploads.
    await Promise.all(
      [...record.showcaseFiles, ...record.deliveryFiles].map((file) =>
        access(projectPath(file.path)),
      ),
    );
  } catch {
    await interaction.editReply(
      "This package's stored files are missing on this host. Submit the package again on the host that will run the bot, or restore its private data/package-files directory.",
    );
    return;
  }
  const payload = buildListingPayload(record);
  try {
    if (
      channel.type === ChannelType.GuildForum ||
      channel.type === ChannelType.GuildMedia
    ) {
      const permissions = channel.permissionsFor(interaction.client.user!);
      if (
        !permissions?.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.AttachFiles,
        ])
      ) {
        await interaction.editReply(
          `Missing View Channel, Send Messages/Create Posts or Attach Files in <#${targetId}>.`,
        );
        return;
      }
      const tag = channel.availableTags.find((tag) => !tag.moderated);
      if (channel.flags.has(ChannelFlags.RequireTag) && !tag) {
        await interaction.editReply(
          `The forum <#${targetId}> requires a tag, but no unmoderated tag is available. Add a usable tag or turn off Require Tags.`,
        );
        return;
      }
      const thread = await channel.threads.create({
        name: record.title.slice(0, 100),
        message: payload,
        ...(channel.flags.has(ChannelFlags.RequireTag) && tag
          ? { appliedTags: [tag.id] }
          : {}),
      });
      record.listingThreadId = thread.id;
      record.listingMessageId = thread.id;
    } else if (channel.isSendable()) {
      const listing = await channel.send(payload);
      record.listingMessageId = listing.id;
    } else {
      await interaction.editReply(
        `The ${record.field} listing channel is not a text, thread, or forum channel.`,
      );
      return;
    }
  } catch (error) {
    const code = (error as { code?: number | string }).code;
    const detail =
      error instanceof Error
        ? (error.message.split("\n")[0] ?? "").slice(0, 250)
        : "Unknown error";
    console.error(
      `Unable to post package to ${targetId}: ${code ?? "unknown"} ${detail}`,
    );
    await interaction.editReply(
      `Cannot post to <#${targetId}>. ${code ? `Discord error ${code}: ` : ""}${detail}. Check Send Messages/Create Posts, Attach Files and forum tags.`,
    );
    return;
  }
  record.status = "approved";
  await updateStore((store) => ({
    ...store,
    packages: { ...store.packages, [record.id]: record },
  }));
  await interaction.message
    .edit({ components: buildReviewPayload(record).components })
    .catch(console.error);
  await notifyRequester(
    interaction.client,
    record,
    "packageApproveMessage.json",
  ).catch(console.error);
  await interaction.editReply(
    `Approved and posted to <#${record.listingThreadId ?? channel.id}>.`,
  );
}

// ── Checkout and payment verification ────────────────────────────────────────
/** Ask the buyer for a gift recipient when needed. */
async function showRecipientForm(
  interaction: ButtonInteraction,
  key: string,
): Promise<void> {
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(`pkg:purchase-form:${key}`)
      .setTitle("Purchase Package")
      .addLabelComponents(
        new LabelBuilder()
          .setLabel("Recipient")
          .setStringSelectMenuComponent(
            new StringSelectMenuBuilder()
              .setCustomId("recipient")
              .setPlaceholder("Choose personal or gift")
              .addOptions(
                { label: "Personal", value: "personal" },
                { label: "Gift", value: "gift" },
              ),
          ),
        new LabelBuilder()
          .setLabel("Gift Recipient (required if Gift)")
          .setUserSelectMenuComponent(
            new UserSelectMenuBuilder()
              .setCustomId("gift")
              .setPlaceholder("Select who should receive this gift")
              .setRequired(false)
              .setMinValues(0)
              .setMaxValues(1),
          ),
      ),
  );
}

/** Show available payment choices for the active purchase. */
async function showPaymentMethods(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  session: PurchaseSession,
): Promise<void> {
  const record = await getPackage(session.packageId);
  if (!record || record.status !== "approved")
    return ephemeralMessage(
      interaction,
      "This package is no longer available.",
    );
  if (!session.confirmedRobloxId)
    return ephemeralMessage(
      interaction,
      "Confirm your Roblox account before choosing a payment method.",
    );
  if (record.price < minimumPackagePrice)
    return ephemeralMessage(
      interaction,
      `This package must be priced at least ${minimumPackagePrice} Robux before checkout.`,
    );
  const balance = (await loadStore()).credits[interaction.user.id] ?? 0;
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## Payment Method\nPlease select how you'd like to pay for **${record.title}**. You may also apply your Robux credits balance towards this payment.`,
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`pkg:method-roblox:${session.key}`)
          .setLabel("Roblox Select (Shirt)")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`pkg:method-stripe:${session.key}`)
          .setLabel("USD (Stripe) — Unavailable")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
        new ButtonBuilder()
          .setCustomId(`pkg:method-credits:${session.key}`)
          .setLabel(`Pay with Credits (R$${balance})`)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(balance < record.price),
      ),
    );
  if (interaction.isModalSubmit())
    await interaction.reply({
      flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2],
      components: [container],
    });
  else await interaction.update({ components: [container] });
}

/** Check whether an order is still in an in-progress state. */
function activeOrder(order: Pick<PackageOrder, "status">): boolean {
  return [
    "paid",
    "sending",
    "pending-review",
    "preparing",
    "awaiting-payment",
  ].includes(order.status);
}

/** Group checkout failures into stable codes without logging account or API data. */
function checkoutFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("No payment shirts")) return "SHIRT_POOL_EMPTY";
  if (message.includes("Roblox cookie") || message.includes("cookie"))
    return "ROBLOX_COOKIE";
  if (message.startsWith("RateLimited,")) return "ROBLOX_RATE_LIMIT";
  if (message.includes("Roblox request failed")) return "ROBLOX_HTTP";
  if (message.includes("shirt price") || message.includes("payment shirt"))
    return "SHIRT_UPDATE";
  if (message.includes("Dock") || message.includes("linked Roblox"))
    return "DOCK_ACCOUNT";
  if (message.includes("active payment") || message.includes("reserved"))
    return "ORDER_RESERVED";
  return "OTHER";
}

/**
 * Keep live and recently retired shirts reserved; release cancelled orders.
 * The caller uses this list only after a purchase click. This function never
 * contacts Roblox or changes a shirt price. A zero result should be diagnosed
 * with `npm run diagnose` and the `shirt_pool_checked` debug event.
 */
type ShirtOrder = Pick<PackageOrder, "assetId" | "status" | "shirtClosed">;

/** Explain shirt availability using aggregate counts without exposing buyers. */
export function inspectPaymentShirts(
  orders: Record<string, ShirtOrder>,
  excludedAssetId?: string,
) {
  const availableUrls: string[] = [];
  const counts = {
    active: 0,
    retired: 0,
    unclosed: 0,
    invalid: 0,
    excluded: 0,
  };
  const savedOrders = Object.values(orders);

  for (const url of new Set(config.packages.paymentShirtUrls)) {
    const assetId = shirtId(url);
    if (!assetId) {
      counts.invalid++;
      continue;
    }
    if (assetId === excludedAssetId) {
      counts.excluded++;
      continue;
    }

    const matchingOrders = savedOrders.filter(
      (order) => order.assetId === assetId,
    );
    if (matchingOrders.some(activeOrder)) counts.active++;
    else if (matchingOrders.some((order) => order.status === "retired"))
      counts.retired++;
    else if (
      matchingOrders.some(
        (order) => order.status !== "cancelled" && order.shirtClosed !== true,
      )
    )
      counts.unclosed++;
    else availableUrls.push(url);
  }

  return { availableUrls, ...counts };
}

/** Return URLs that checkout may assign to a new order. */
export function availablePaymentShirts(
  orders: Record<string, ShirtOrder>,
  excludedAssetId?: string,
): string[] {
  return inspectPaymentShirts(orders, excludedAssetId).availableUrls;
}

/**
 * Prepare a Roblox shirt checkout and show the payment instructions.
 * Verify Dock's current link, reserve one configured shirt, save `preparing`,
 * reprice through Roblox, then save `awaiting-payment`. A retry uses the saved
 * reservation. Do not move the price call before the durable reservation.
 */
async function showRobloxPayment(
  interaction: ButtonInteraction,
  chooseAnother: boolean,
): Promise<void> {
  const session = purchases.get(interaction.user.id);
  const record = session ? await getPackage(session.packageId) : undefined;
  if (
    !session ||
    !record ||
    record.status !== "approved" ||
    !session.kind ||
    !session.recipientId ||
    !session.confirmedRobloxId
  ) {
    return ephemeralMessage(
      interaction,
      "Confirm your Roblox account before checkout.",
    );
  }

  const recipientId = session.recipientId;
  await interaction.deferUpdate();
  let phase = "dock_link";
  try {
    await withShirtReservation(async () => {
      const robloxId = await linkedRobloxId(interaction.user.id);
      if (robloxId !== session.confirmedRobloxId) {
        throw new Error(
          "Your Dock-linked Roblox account changed. Click Purchase again and confirm the new account.",
        );
      }

      phase = "load_orders";
      const store = await loadStore();
      debugEvent("package", "checkout_loaded", {
        interactionId: interaction.id,
        userId: interaction.user.id,
        packageId: record.id,
        orderId: session.orderId,
        count: Object.keys(store.orders).length,
        phase: chooseAnother ? "switch_shirt" : "initial_shirt",
      });
      const existing = session.orderId
        ? store.orders[session.orderId]
        : undefined;
      phase = "check_reservations";
      const otherOrders = Object.values(store.orders).filter(
        (order) => order.id !== existing?.id,
      );
      if (
        record.saleType === "singular" &&
        otherOrders.some(
          (order) =>
            order.packageId === record.id &&
            (activeOrder(order) ||
              (order.status === "retired" &&
                order.buyerId !== interaction.user.id)),
        )
      ) {
        throw new Error("This package is reserved by another buyer.");
      }
      if (
        otherOrders.some(
          (order) =>
            order.buyerId === interaction.user.id && activeOrder(order),
        )
      ) {
        throw new Error(
          "You already have an active payment. Finish it before starting another.",
        );
      }

      let order = existing;
      if (
        existing &&
        ["paid", "sending", "delivered"].includes(existing.status)
      )
        throw new Error("This payment has already been processed.");
      if (
        existing?.status === "awaiting-payment" &&
        (Date.parse(existing.expiresAt ?? "") <= Date.now() ||
          existing.shirtClosed)
      )
        throw new Error(
          "This payment has expired. If you paid, press I've Paid or open a support ticket. Unpaid reservations are reconciled automatically.",
        );
      if (existing?.status === "preparing") {
        // A failed cookie request leaves this reservation intact; retry the same shirt after recovery.
        if (!existing.assetId)
          throw new Error(
            "This checkout is missing its payment shirt. Contact management.",
          );
        phase = "retry_price";
        await updateShirtPrice(existing.assetId, existing.amount);
        existing.status = "awaiting-payment";
        existing.expiresAt = new Date(Date.now() + 3600000).toISOString();
        existing.shirtClosed = false;
        existing.closedAt = undefined;
        await updateStore((current) => {
          current.orders[existing.id] = existing;
          return current;
        });
      }
      if (!existing || chooseAnother || !activeOrder(existing)) {
        phase = "select_shirt";
        const pool = inspectPaymentShirts(store.orders, existing?.assetId);
        const orderReserved = await reservedOrderShirtIds();
        const choices = freeRotationShirts(pool.availableUrls, orderReserved);
        debugEvent("package", "shirt_pool_checked", {
          interactionId: interaction.id,
          packageId: record.id,
          available: choices.length,
          reserved:
            pool.active +
            pool.retired +
            pool.unclosed +
            (pool.availableUrls.length - choices.length),
          activeReservations: pool.active,
          retiredReservations: pool.retired,
          unclosedReservations: pool.unclosed,
          invalidShirts: pool.invalid,
          excludedShirts: pool.excluded,
          count: Object.keys(store.orders).length,
        });
        if (!choices.length)
          throw new Error(
            "No payment shirts are available. Try again later or contact management.",
          );
        const url = choices[randomInt(choices.length)];
        if (!url)
          throw new Error(
            "Could not select a payment shirt. Please try again.",
          );
        const assetId = shirtId(url);
        if (!assetId)
          throw new Error("The selected payment shirt URL is invalid.");
        const amount = chargedPrice(record.price);
        if (existing?.status === "awaiting-payment") {
          phase = "retire_previous";
          await retireShirt(existing);
          const sale = await checkOrderSale(existing, store);
          if (sale) {
            existing.status = "paid";
            existing.transactionId = sale;
            await updateStore((current) => {
              current.orders[existing.id] = existing;
              return current;
            });
            throw new Error(
              "A payment was found on your previous shirt. Press I've Paid to receive your package.",
            );
          }
          existing.status = "retired";
          await updateStore((current) => {
            current.orders[existing.id] = existing;
            return current;
          });
        }
        const now = new Date();
        order = {
          checkoutKey: session.key,
          id: randomBytes(12).toString("hex"),
          packageId: record.id,
          buyerId: interaction.user.id,
          recipientId,
          gift: session.kind === "gift",
          payment: "roblox",
          status: "preparing",
          amount,
          assetId,
          robloxId,
          shirtUrl: url,
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 3600000).toISOString(),
        };
        debugEvent("package", "shirt_reserved", {
          interactionId: interaction.id,
          packageId: record.id,
          orderId: order.id,
          assetId,
          status: order.status,
        });
        const next = order;
        phase = "save_reservation";
        await updateStore((current) => {
          current.orders[next.id] = next;
          return current;
        });
        session.orderId = order.id;
        phase = "update_price";
        try {
          await updateShirtPrice(assetId, amount);
          order.status = "awaiting-payment";
          await updateStore((current) => {
            current.orders[next.id] = next;
            return current;
          });
          debugEvent("package", "shirt_priced", {
            orderId: order.id,
            assetId,
            status: order.status,
          });
        } catch (error) {
          console.warn(
            `Package checkout ${checkoutFailureCode(error)} at ${phase}: ${order.id} (error ${errorCode(error)})`,
          );
          throw error;
        }
      }
      phase = "show_payment";
      if (!order?.shirtUrl) throw new Error("Payment shirt is missing.");
      const container = new ContainerBuilder()
        .clearAccentColor()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `## Payment Required\nPayment is required for **${record.title}**. Please pay via the button below. This payment will expire <t:${Math.floor(Date.parse(order.expiresAt!) / 1000)}:R>.\n\n-# Charged price: ${order.amount} R$ (includes Roblox TAX fees)`,
          ),
        )
        .addActionRowComponents(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setLabel("Purchase")
              .setStyle(ButtonStyle.Link)
              .setURL(order.shirtUrl),
            new ButtonBuilder()
              .setCustomId(`pkg:paid:${session.key}`)
              .setLabel("I've Paid")
              .setStyle(ButtonStyle.Success),
          ),
        )
        .addActionRowComponents(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`pkg:shirt-new:${session.key}`)
              .setLabel("Already Own This? Get a Different One")
              .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
              .setCustomId(`pkg:back:${session.key}`)
              .setLabel("Go Back")
              .setStyle(ButtonStyle.Secondary),
          ),
        );
      await interaction.editReply({ components: [container] });
    });
  } catch (error) {
    debugEvent("package", "checkout_failed", {
      interactionId: interaction.id,
      orderId: session?.orderId,
      phase,
      reasonCode: checkoutFailureCode(error),
      errorCode: errorCode(error),
    });
    await interaction.followUp({
      content:
        error instanceof Error ? error.message : "Roblox checkout unavailable.",
      flags: [MessageFlags.Ephemeral],
    });
  }
}

/** Confirm a Roblox sale before marking the order paid. */
async function verifyRobloxPayment(
  interaction: ButtonInteraction,
): Promise<void> {
  const session = purchases.get(interaction.user.id);
  const store = await loadStore();
  const order = session?.orderId ? store.orders[session.orderId] : undefined;
  if (
    !order ||
    order.buyerId !== interaction.user.id ||
    !order.assetId ||
    !order.robloxId ||
    !order.expiresAt
  )
    return ephemeralMessage(interaction, "No active Roblox payment found.");
  if (!["awaiting-payment", "paid"].includes(order.status))
    return ephemeralMessage(interaction, "This order cannot be claimed again.");
  await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
  if (order.status === "awaiting-payment") {
    const transactionId = await checkOrderSale(order, store);
    if (!transactionId) {
      debugEvent("package", "sale_pending", {
        orderId: order.id,
        assetId: order.assetId,
      });
      return void (await interaction.editReply(
        "No matching purchase found yet. Wait for Roblox sales logs to update, then press I've Paid again. Do not purchase twice.",
      ));
    }
    order.transactionId = transactionId;
    order.status = "paid";
    await updateStore((current) => {
      current.orders[order.id] = order;
      return current;
    });
    debugEvent("package", "sale_verified", {
      orderId: order.id,
      assetId: order.assetId,
      status: order.status,
    });
  }
  const delivered = await deliverOrder(interaction.client, order, false);
  debugEvent("package", "delivery_finished", {
    orderId: order.id,
    status: delivered ? "delivered" : "delivery_pending",
  });
  if (order.assetId) await retireShirt(order).catch(console.error);
  purchases.delete(interaction.user.id);
  try {
    await interaction.editReply(
      delivered
        ? `Payment verified. Package and receipt delivered to <@${order.recipientId}> by DM.`
        : supportDeliveryMessage(order),
    );
  } finally {
    await removeSoldListing(interaction.client, order);
  }
}

/** Accept or reject payment after manual staff review. */
async function reviewManualPayment(
  interaction: ButtonInteraction,
  orderId: string,
  confirm: boolean,
): Promise<void> {
  if (!isReviewer(interaction))
    return ephemeralMessage(
      interaction,
      "Only package management can verify payments.",
    );
  const store = await loadStore();
  const order = store.orders[orderId];
  if (!order || order.status !== "pending-review")
    return ephemeralMessage(
      interaction,
      "This payment is no longer awaiting review.",
    );
  if (!confirm) {
    order.status = "cancelled";
    await updateStore((current) => ({
      ...current,
      orders: { ...current.orders, [order.id]: order },
    }));
    await interaction.message.edit({
      content: `${interaction.message.content}\nRejected by <@${interaction.user.id}>.`,
      components: [],
    });
    await ephemeralMessage(interaction, "Payment claim rejected.");
    return;
  }
  await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
  const delivered = await deliverOrder(interaction.client, order, false);
  try {
    await interaction.message
      .edit({
        content: `${interaction.message.content}\nConfirmed by <@${interaction.user.id}>.`,
        components: [],
      })
      .catch(console.error);
    await interaction.editReply(
      delivered
        ? "Payment confirmed and package delivered."
        : supportDeliveryMessage(order),
    );
  } finally {
    await removeSoldListing(interaction.client, order);
  }
}

/** Debit the buyer balance and proceed to delivery. */
async function payWithCredits(
  interaction: ButtonInteraction,
  session: PurchaseSession,
): Promise<void> {
  const record = await getPackage(session.packageId);
  if (
    !record ||
    record.status !== "approved" ||
    !session.recipientId ||
    !session.kind ||
    !session.confirmedRobloxId
  )
    return ephemeralMessage(
      interaction,
      "Confirm your Roblox account before checkout.",
    );
  const store = await loadStore();
  if (
    Object.values(store.orders).some(
      (order) =>
        (activeOrder(order) || order.status === "retired") &&
        (order.buyerId === interaction.user.id ||
          (record.saleType === "singular" && order.packageId === record.id)),
    )
  )
    return ephemeralMessage(
      interaction,
      "An active payment already exists for this checkout.",
    );
  const balance = store.credits[interaction.user.id] ?? 0;
  if (balance < record.price)
    return ephemeralMessage(
      interaction,
      `Not enough credits. Balance: ${balance} Rs$; required: ${record.price} Rs$.`,
    );
  await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
  // Check the current Dock link again before moving credits out of the buyer's balance.
  if (
    (await linkedRobloxId(interaction.user.id)) !== session.confirmedRobloxId
  ) {
    await interaction.editReply(
      "Your Dock-linked Roblox account changed. Click Purchase again and confirm the new account.",
    );
    return;
  }
  const order: PackageOrder = {
    id: randomBytes(7).toString("hex"),
    packageId: record.id,
    buyerId: interaction.user.id,
    recipientId: session.recipientId,
    gift: session.kind === "gift",
    payment: "credits",
    status: "paid",
    amount: record.price,
    createdAt: new Date().toISOString(),
  };
  await updateStore((current) => {
    applyCreditChange(
      current,
      order.buyerId,
      order.buyerId,
      "purchase",
      record.price,
      order.id,
    );
    current.orders[order.id] = order;
    return current;
  });
  // Purchases are logged in the package sales channel; credit usage remains in the ledger.
  try {
    const delivered = await deliverOrder(interaction.client, order, false);
    purchases.delete(interaction.user.id);
    try {
      await interaction.editReply(
        delivered
          ? `Credits accepted. Package and receipt sent to <@${order.recipientId}> by DM.`
          : supportDeliveryMessage(order),
      );
    } finally {
      await removeSoldListing(interaction.client, order);
    }
  } catch (error) {
    if (order.status === "paid") {
      await updateStore((current) => {
        applyCreditChange(
          current,
          order.buyerId,
          order.buyerId,
          "refund",
          record.price,
          order.id,
        );
        current.orders[order.id] = { ...order, status: "cancelled" };
        return current;
      });
      // The refund remains in credit history.
    }
    throw error;
  }
}

// ── File delivery and recovery ────────────────────────────────────────────────
/** Explain how staff can finish a delivery that needs help. */
function supportDeliveryMessage(order: PackageOrder): string {
  return `Payment confirmed, but automatic DM delivery could not complete. Please open a support ticket and provide order **${order.receipt ?? order.id}**. Do not pay again.`;
}

type PackageDeliveryTemplate = {
  title: string;
  body: string;
  footer?: string;
};

/** Build the delivered product message and receipt. */
export function buildPackageDeliveryPayload(
  record: PackageRecord,
  order: PackageOrder,
  receipt: string,
  template: PackageDeliveryTemplate,
) {
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${replaceTokens(template.title, record, order, receipt)}`,
      ),
      new TextDisplayBuilder().setContent(
        replaceTokens(template.body, record, order, receipt),
      ),
    );
  const files = record.deliveryFiles.map(
    (file) =>
      new AttachmentBuilder(projectPath(file.path), { name: file.name }),
  );
  for (const file of record.deliveryFiles) {
    container.addFileComponents(
      new FileBuilder().setURL(`attachment://${file.name}`),
    );
  }
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# ${replaceTokens(template.footer || "Order #: {order}", record, order, receipt)}`,
    ),
  );
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files,
    allowedMentions: { parse: [] as [] },
  };
}

/**
 * Send product files and record delivery status.
 * Mark `sending` before the DM to avoid duplicate delivery after a retry.
 * If the DM fails, keep the paid order as `delivery-pending` for staff recovery;
 * never tell the buyer to pay again. Log and notification retries run in sweep.
 */
async function deliverOrder(
  client: Client,
  order: PackageOrder,
  removeListing = true,
): Promise<boolean> {
  const record = await getPackage(order.packageId);
  if (!record || record.status !== "approved")
    throw new Error(
      "Package is no longer available. Contact management for payment recovery.",
    );
  if (["delivered", "delivery-pending", "sending"].includes(order.status))
    throw new Error("Order already processed or needs management recovery.");
  const store = await loadStore();
  const receipt = order.receipt ?? createReceipt(store);
  order.receipt = receipt;
  order.status = "sending";
  await updateStore((current) => {
    current.orders[order.id] = order;
    return current;
  });
  let delivered = false;
  try {
    const template = await readJson<PackageDeliveryTemplate>(
      projectPath("data", "packageDeliveryMessage.json"),
    );
    const recipient = await client.users.fetch(order.recipientId);
    await recipient.send(
      buildPackageDeliveryPayload(record, order, receipt, template),
    );
    delivered = true;
  } catch (error) {
    console.error(
      `Package delivery requires support (${receipt}, error ${errorCode(error)}).`,
    );
    debugEvent("package", "delivery_failed", {
      orderId: order.id,
      phase: "recipient_dm",
      errorCode: errorCode(error),
    });
  }
  order.status = delivered ? "delivered" : "delivery-pending";
  order.saleLogPending = true;
  order.saleLogDelivery = delivered
    ? "Sent by DM"
    : "Pending — support ticket required";
  order.packerNotice = "pending";
  order.supporterNotice = "pending";
  await updateStore((current) => {
    // Rotate announcement wording for each new sale and preserve it for retries.
    order.supporterVariant =
      Object.values(current.orders).filter(
        (item) => item.supporterVariant !== undefined,
      ).length % supporterMessages.length;
    return {
      ...current,
      orders: { ...current.orders, [order.id]: order },
      packages: {
        ...current.packages,
        [record.id]:
          record.saleType === "singular"
            ? { ...record, status: "sold" }
            : record,
      },
    };
  });
  await logPackage(client, record, order, order.saleLogDelivery).catch(
    (error) =>
      console.error(
        `Package log pending (${receipt}):`,
        error instanceof Error ? error.message : error,
      ),
  );
  await sendSaleNotifications(client, record, order);
  if (record.customizable)
    await createCustomizationTicket(client, record, order).catch((error) =>
      console.error("Customization ticket failed:", receipt, error),
    );
  if (removeListing) await removeSoldListing(client, order);
  return delivered;
}

/** Remove a one-off listing after its sale. */
async function removeSoldListing(
  client: Client,
  order: PackageOrder,
): Promise<void> {
  const record = await getPackage(order.packageId);
  if (
    !record ||
    record.status !== "sold" ||
    record.saleType !== "singular" ||
    !record.listingMessageId
  )
    return;
  try {
    const channel = await client.channels.fetch(
      record.listingThreadId ?? config.packages.listingChannels[record.field],
    );
    if (record.listingThreadId && channel?.isThread()) await channel.delete();
    else if (channel?.isTextBased() && "messages" in channel)
      await channel.messages.delete(record.listingMessageId);
  } catch (error) {
    if (
      ![10003, 10008].includes(
        Number((error as { code?: number | string })?.code),
      )
    )
      console.error(
        `Unable to remove sold listing ${record.id}:`,
        error instanceof Error ? error.message : error,
      );
  }
}

/** Open a private fulfillment ticket for customized items. */
async function createCustomizationTicket(
  client: Client,
  record: PackageRecord,
  order: PackageOrder,
): Promise<void> {
  if (!validSnowflake(config.packages.customizationTicketCategory))
    throw new Error("Customization category not configured.");
  const guild = await client.guilds.fetch(config.guildId);
  const recipient = await guild.members
    .fetch(order.recipientId)
    .catch(() => null);
  const buyer = await guild.members.fetch(order.buyerId).catch(() => null);
  if (!recipient)
    throw new Error("Ticket recipient is no longer in the server.");
  const safeName = `package-${record.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)}-${order.id.slice(0, 5)}`;
  const category = await guild.channels
    .fetch(config.packages.customizationTicketCategory)
    .catch(() => null);
  if (category?.type !== ChannelType.GuildCategory)
    throw new Error("Customization category is unavailable.");
  const ticket = await guild.channels.create({
    name: safeName,
    type: ChannelType.GuildText,
    parent: config.packages.customizationTicketCategory,
    permissionOverwrites: [
      { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
      ...(client.user
        ? [
            {
              id: client.user.id,
              allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
              ],
            },
          ]
        : []),
      {
        id: recipient.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
        ],
      },
      ...(buyer && buyer.id !== recipient.id
        ? [
            {
              id: buyer.id,
              allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
                PermissionFlagsBits.AttachFiles,
              ],
            },
          ]
        : []),
      ...reviewRoles.map((roleId) => ({
        id: roleId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
        ],
      })),
    ],
  });
  await ticket.send(
    `Customization ticket for **${record.title}**. Buyer: <@${order.buyerId}>. Recipient: <@${order.recipientId}>. Order: ${order.receipt}.`,
  );
}

// ── Discord forms and package message layouts ────────────────────────────────
/** Build the initial package submission form. */
function buildRequestModal(): ModalBuilder {
  return new ModalBuilder()
    .setCustomId("pkg:request-form")
    .setTitle("Submit Package (1/2)")
    .addLabelComponents(
      new LabelBuilder().setLabel("Field").setStringSelectMenuComponent(
        new StringSelectMenuBuilder()
          .setCustomId("field")
          .setPlaceholder("Select a field")
          .addOptions(fields.map((value) => ({ label: value, value }))),
      ),
      inputLabel(
        "product",
        "Product",
        "For example: Liveries",
        TextInputStyle.Short,
        100,
      ),
      inputLabel(
        "title",
        "Title",
        "The title of this package",
        TextInputStyle.Short,
        100,
      ),
      new LabelBuilder()
        .setLabel("Customizable?")
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId("customizable")
            .setPlaceholder("Is this package customizable?")
            .addOptions(
              { label: "No", value: "no" },
              { label: "Yes", value: "yes" },
            ),
        ),
    );
}

/** Build the detailed package submission form. */
function buildDetailsModal(key: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(`pkg:details-form:${key}`)
    .setTitle("Submit Package (2/2)")
    .addLabelComponents(
      inputLabel(
        "description",
        "Description / Contents",
        "What is included in this package?",
        TextInputStyle.Paragraph,
        2000,
      ),
      inputLabel(
        "price",
        "Price (tax not included)",
        "At least 30 Robux",
        TextInputStyle.Short,
        12,
      ),
      new LabelBuilder().setLabel("Sale type").setStringSelectMenuComponent(
        new StringSelectMenuBuilder()
          .setCustomId("sale-type")
          .setPlaceholder("Select sale type")
          .addOptions(
            {
              label: "Singular Sale",
              value: "singular",
              description: "Sold once, then delisted.",
            },
            {
              label: "Multiple Sales",
              value: "multiple",
              description: "Remains listed for repeat purchases.",
            },
          ),
      ),
      new LabelBuilder()
        .setLabel("Showcase Files")
        .setDescription("Public preview files. Add 1–10 files.")
        .setFileUploadComponent(
          new FileUploadBuilder()
            .setCustomId("showcase-files")
            .setMinValues(1)
            .setMaxValues(10)
            .setRequired(true),
        ),
      new LabelBuilder()
        .setLabel("Delivery Files")
        .setDescription("Private files sent to the buyer. Add 1–10 files.")
        .setFileUploadComponent(
          new FileUploadBuilder()
            .setCustomId("delivery-files")
            .setMinValues(1)
            .setMaxValues(10)
            .setRequired(true),
        ),
    );
}

/** Build the staff denial reason form. */
function buildDenialModal(packageId: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(`pkg:deny-form:${packageId}`)
    .setTitle("Deny Package")
    .addLabelComponents(
      inputLabel(
        "reason",
        "Reason for denial",
        "Explain why this package was denied.",
        TextInputStyle.Paragraph,
        1000,
      ),
    );
}

/** Create a labeled text field for a modal. */
function inputLabel(
  id: string,
  label: string,
  placeholder: string,
  style: TextInputStyle,
  max: number,
): LabelBuilder {
  return new LabelBuilder()
    .setLabel(label)
    .setTextInputComponent(
      new TextInputBuilder()
        .setCustomId(id)
        .setStyle(style)
        .setPlaceholder(placeholder)
        .setRequired(true)
        .setMaxLength(max),
    );
}

/** Build the staff package review message. */
function buildReviewPayload(record: PackageRecord) {
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${record.title}\n**Field:** ${record.field} · **Product:** ${record.product}\n**Price:** ${record.price} Rs$ · **Type:** ${record.saleType === "singular" ? "Singular Sale" : "Multiple Sales"}\n**Customizable:** ${record.customizable ? "Yes" : "No"}\n**Requested by:** <@${record.requestedBy}>\n\n${record.description}`,
      ),
    );
  addShowcase(container, record.showcaseFiles);
  const includeDelivery =
    record.showcaseFiles.length + record.deliveryFiles.length <= 10;
  container.addSeparatorComponents(
    new SeparatorBuilder()
      .setDivider(true)
      .setSpacing(SeparatorSpacingSize.Small),
  );
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `**Delivery Files**\n${record.deliveryFiles.map((file) => file.name).join("\n")}`,
    ),
  );
  if (includeDelivery)
    for (const file of record.deliveryFiles)
      container.addFileComponents(
        new FileBuilder().setURL(`attachment://${file.name}`),
      );
  if (record.status === "pending") {
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`pkg:accept:${record.id}`)
          .setLabel("Accept")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`pkg:deny:${record.id}`)
          .setLabel("Deny")
          .setStyle(ButtonStyle.Danger),
      ),
    );
  } else {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `**Review status:** ${record.status}`,
      ),
    );
  }
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files: fileAttachments(
      includeDelivery
        ? [...record.showcaseFiles, ...record.deliveryFiles]
        : record.showcaseFiles,
    ),
    allowedMentions: { parse: [] as [] },
  };
}

/** Build the private response shown during review. */
function buildPrivateReviewPayload(record: PackageRecord) {
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `**Private delivery files — ${record.title}**\nPackage ID: ${record.id}`,
      ),
    );
  for (const file of record.deliveryFiles)
    container.addFileComponents(
      new FileBuilder().setURL(`attachment://${file.name}`),
    );
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files: fileAttachments(record.deliveryFiles),
    allowedMentions: { parse: [] as [] },
  };
}

/** Build the public marketplace listing. */
function buildListingPayload(record: PackageRecord) {
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${record.title}\n- **Packer:** <@${record.requestedBy}>\n- **Product:** ${record.product}\n- **Description/Contents:**`,
      ),
    );
  for (const chunk of record.description.match(/[\s\S]{1,1900}/g) ?? [
    "No description provided.",
  ]) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(chunk),
    );
  }
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `- **Price:** ${record.price}R$\n- **Customizable:** ${record.customizable ? "Yes" : "No"}`,
    ),
  );
  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`pkg:buy:${record.id}`)
        .setLabel("Claim/Purchase Package")
        .setStyle(ButtonStyle.Primary),
    ),
  );
  addShowcase(container, record.showcaseFiles);
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files: fileAttachments(record.showcaseFiles),
    allowedMentions: { parse: [] as [] },
  };
}

/** Attach uploaded preview files to a message container. */
function addShowcase(container: ContainerBuilder, files: PackageFile[]): void {
  const media = files.filter((file) =>
    /^(image\/|video\/)/.test(file.contentType),
  );
  const links = files.filter((file) => !media.includes(file));
  if (media.length) {
    container.addSeparatorComponents(
      new SeparatorBuilder()
        .setDivider(true)
        .setSpacing(SeparatorSpacingSize.Small),
    );
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        media.map((file) =>
          new MediaGalleryItemBuilder()
            .setURL(`attachment://${file.name}`)
            .setDescription(file.name.slice(0, 100)),
        ),
      ),
    );
  }
  if (links.length) {
    container.addSeparatorComponents(
      new SeparatorBuilder()
        .setDivider(true)
        .setSpacing(SeparatorSpacingSize.Small),
    );
    for (const file of links)
      container.addFileComponents(
        new FileBuilder().setURL(`attachment://${file.name}`),
      );
  }
}

/** Download and validate submitted package files. */
async function persistUploads(
  attachments: Iterable<Attachment>,
  baseDir: string,
  group: string,
): Promise<PackageFile[]> {
  const files: PackageFile[] = [];
  let totalSize = 0;
  const directory = path.join(baseDir, group);
  await mkdir(directory, { recursive: true });
  for (const [index, attachment] of [...attachments].entries()) {
    totalSize += attachment.size;
    if (attachment.size > maxFileBytes || totalSize > maxUploadBytes)
      throw new Error(
        "Package uploads exceed the configured Discord delivery limit.",
      );
    const safeName =
      path
        .basename(attachment.name)
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(-100) || `file-${index + 1}`;
    const name = `${group}-${index + 1}-${safeName}`;
    const response = await fetch(attachment.url, {
      signal: AbortSignal.timeout(120000),
    });
    if (!response.ok || !response.body)
      throw new Error(`Could not download uploaded file ${safeName}.`);
    await pipeline(
      Readable.fromWeb(
        response.body as import("node:stream/web").ReadableStream,
      ),
      createWriteStream(path.join(directory, name)),
    );
    files.push({
      name,
      path: path.join(
        "data",
        path.relative(projectPath("data"), path.join(directory, name)),
      ),
      contentType: attachment.contentType ?? "application/octet-stream",
      size: attachment.size,
    });
  }
  return files;
}

/** Convert stored file records to Discord upload attachments. */
function fileAttachments(files: PackageFile[]): AttachmentBuilder[] {
  return files.map(
    (file) =>
      new AttachmentBuilder(projectPath(file.path), { name: file.name }),
  );
}

/** DM a requester using a saved message template. */
async function notifyRequester(
  client: Client,
  record: PackageRecord,
  templateFile: string,
  extra: Record<string, string> = {},
): Promise<void> {
  const template = await readJson<{ title: string; body: string }>(
    projectPath("data", templateFile),
  );
  const requester = await client.users
    .fetch(record.requestedBy)
    .catch(() => null);
  if (!requester) return;
  const body = replaceTokens(
    template.body,
    record,
    undefined,
    undefined,
    extra,
  );
  await requester
    .send({
      flags: [MessageFlags.IsComponentsV2],
      components: [
        new ContainerBuilder().addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `## ${replaceTokens(template.title, record, undefined, undefined, extra)}\n${body}`,
          ),
        ),
      ],
    })
    .catch(() => undefined);
}

/** Fill a message template with order and package values. */
function replaceTokens(
  text: string,
  record: PackageRecord,
  order?: PackageOrder,
  receipt?: string,
  extra: Record<string, string> = {},
): string {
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
  return text.replace(
    /\{([a-zA-Z]+)\}/g,
    (match, key: string) => values[key] ?? match,
  );
}

/** Generate an unused purchase receipt number. */
function createReceipt(store: PackageStore): string {
  const existing = new Set(
    Object.values(store.orders)
      .map((order) => order.receipt)
      .filter(Boolean),
  );
  let receipt = "";
  do receipt = `RD-${randomBytes(4).toString("hex").toUpperCase()}`;
  while (existing.has(receipt));
  return receipt;
}

/** Check whether the member may approve or deny packages. */
function isReviewer(interaction: Interaction): boolean {
  if (
    !interaction.inGuild() ||
    !interaction.member ||
    !("roles" in interaction.member)
  )
    return false;
  const roles = interaction.member.roles;
  return Array.isArray(roles)
    ? reviewRoles.some((id) => roles.includes(id))
    : reviewRoles.some((id) => roles.cache.has(id));
}

/** Send a private error or status notice for an interaction. */
async function ephemeralMessage(
  interaction: Interaction,
  text: string,
): Promise<void> {
  if (!interaction.isRepliable()) return;
  if (interaction.deferred && !interaction.replied)
    await interaction.editReply({ content: text });
  else if (interaction.replied)
    await interaction.followUp({
      content: text,
      flags: [MessageFlags.Ephemeral],
    });
  else
    await interaction.reply({ content: text, flags: [MessageFlags.Ephemeral] });
}

/** Validate a Discord ID before using it in a channel lookup. */
function validSnowflake(value: string): boolean {
  return /^\d{17,20}$/.test(value);
}

// ── Durable store, templates, and audit messages ─────────────────────────────
/** Fill missing collections in older package store data. */
function normalizeStore(raw: Partial<PackageStore> | null): PackageStore {
  return {
    packages: raw?.packages ?? {},
    orders: raw?.orders ?? {},
    credits: raw?.credits ?? {},
    creditHistory: raw?.creditHistory ?? [],
  };
}

/** Load the packages, orders, and credits JSON store. */
async function loadStore(): Promise<PackageStore> {
  try {
    return normalizeStore(
      JSON.parse(await readFile(storePath, "utf8")) as Partial<PackageStore>,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (hasExternalDataDirectory)
        throw new Error(
          "Persistent package ledger is missing. Restore packages.json before accepting purchases or changing balances.",
        );
      return normalizeStore(null);
    }
    throw error;
  }
}

/** Identify group sales already covered by the package-specific supporter notification. */
export async function packageOwnsGroupSale(sale: {
  id: string;
  buyerId: string;
  assetId: string;
  amount: number;
  createdAt: number;
}): Promise<boolean> {
  const store = await loadStore();
  return Object.values(store.orders).some((order) => {
    if (order.payment !== "roblox") return false;
    if (order.transactionId === sale.id) return true;
    if (order.transactionId || order.status === "cancelled") return false;
    return (
      order.assetId === sale.assetId &&
      order.robloxId === sale.buyerId &&
      Math.floor((order.amount * 70) / 100) === sale.amount &&
      sale.createdAt >= Date.parse(order.createdAt) &&
      sale.createdAt <= Date.parse(order.closedAt ?? order.expiresAt ?? "")
    );
  });
}

/** Eligible logged package earnings for the payout ledger (no Discord message scraping). */
export async function listPackagePayoutSales(): Promise<
  import("./payoutStore.js").PayoutSale[]
> {
  const store = await loadStore();
  return Object.values(store.orders).flatMap((order) => {
    const record = store.packages[order.packageId];
    if (
      !record ||
      !order.saleLogMessageId ||
      order.saleLogHoldPayout ||
      !["delivered", "delivery-pending"].includes(order.status) ||
      !Number.isSafeInteger(order.amount) ||
      order.amount <= 0
    )
      return [];
    if (order.payment === "roblox" && !order.transactionId) return [];
    if (!["roblox", "roblox-manual", "credits"].includes(order.payment))
      return [];
    const net =
      order.payment === "credits"
        ? order.amount
        : Math.floor((order.amount * 70) / 100);
    return [
      {
        key: `package:${order.id}`,
        designer: record.requestedBy,
        amount: Math.round((net * 85) / 100),
      },
    ];
  });
}

/** Check private files without exposing filenames or delivery contents. */
async function packageFilesAvailable(record: PackageRecord): Promise<boolean> {
  if (!record.deliveryFiles?.length || !record.showcaseFiles?.length)
    return false;
  try {
    await Promise.all(
      [...record.showcaseFiles, ...record.deliveryFiles].map((file) =>
        access(projectPath(file.path)),
      ),
    );
    return true;
  } catch {
    return false;
  }
}

/** Summarize the live ledger, without printing customer information or secrets. */
export async function inspectPackageStorage() {
  const exists = await access(storePath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  const store = await loadStore();
  const records = Object.values(store.packages);
  const approved = records.filter((record) => record.status === "approved");
  const checks = await Promise.all(approved.map(packageFilesAvailable));
  return {
    directory: projectPath("data"),
    exists,
    approved: approved.length,
    sold: records.filter((record) => record.status === "sold").length,
    pending: records.filter((record) => record.status === "pending").length,
    orders: Object.keys(store.orders).length,
    missingFiles: checks.filter((ok) => !ok).length,
  };
}

/** Find one package record by ID. */
async function getPackage(id: string): Promise<PackageRecord | undefined> {
  return (await loadStore()).packages[id];
}

/** Serialize a package store update to avoid overlapping writes. */
async function updateStore(
  updater: (store: PackageStore) => PackageStore,
): Promise<void> {
  writeQueue = writeQueue
    .catch(() => undefined)
    .then(async () => {
      const next = updater(await loadStore());
      await writeJson(storePath, next);
    });
  await writeQueue;
}

/** Read a typed JSON file used by package panels. */
async function readJson<T>(filePath: string): Promise<T> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const fallback = defaultPackageMessages[path.basename(filePath)];
    if (!fallback) throw error;
    await writeJson(filePath, fallback);
    debugEvent("package", "template_created", {
      phase: path.basename(filePath),
    });
    return fallback as T;
  }
}

/** Persist a JSON file used by package panels. */
async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, filePath);
}

/** Build the private sale and delivery audit entry. */
export function buildPackageLogPayload(
  record: PackageRecord | undefined,
  order: PackageOrder,
  delivery: string,
  loggedAt = Date.now(),
  holdPayout = false,
  usernames: Record<string, string> = {},
) {
  const credits = order.payment === "credits";
  const net = credits ? order.amount : Math.floor((order.amount * 70) / 100);
  const payout = Math.round((net * 85) / 100);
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
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Package Log"),
    )
    .addSeparatorComponents(
      new SeparatorBuilder()
        .setDivider(true)
        .setSpacing(SeparatorSpacingSize.Small),
    )
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(body))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `-# Logged at <t:${Math.floor(loggedAt / 1000)}:F>`,
      ),
    );
  if (delivery !== "Sent by DM") {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `-# Order #${order.receipt ?? order.id} • ${delivery}`,
      ),
    );
  }
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    allowedMentions: { parse: [] as [] },
  };
}

/** Fetch and validate the private sale log destination. */
async function fetchPackageLogChannel(client: Client) {
  const id = config.packages.logChannel;
  if (!validSnowflake(id))
    throw new Error("Package log channel is not configured in src/config.ts.");
  const channel = await client.channels.fetch(id, { force: true });
  if (
    !channel ||
    channel.type !== ChannelType.GuildText ||
    channel.guildId !== config.guildId
  )
    throw new Error(
      `Package log channel ${id} must be a text channel in the configured server.`,
    );
  const everyone = channel.permissionsFor(channel.guild.roles.everyone);
  if (!everyone || everyone.has(PermissionFlagsBits.ViewChannel))
    console.warn(
      `Package log channel ${id} may be public. Restrict View Channel to staff to keep payout records private.`,
    );
  const bot =
    channel.guild.members.me ?? (await channel.guild.members.fetchMe());
  if (
    !channel
      .permissionsFor(bot)
      ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])
  )
    console.warn(
      `Package log channel ${id}: cached permissions indicate missing View Channel or Send Messages. Discord will authorize the send.`,
    );
  return channel;
}

/** Verify that the configured private package log channel exists. */
export async function checkPackageLogChannel(client: Client): Promise<void> {
  const channel = await fetchPackageLogChannel(client);
  console.log(`Package log channel ready: #${channel.name} (${channel.id})`);
}

/** Post a sale or delivery audit entry and save its message ID. */
async function logPackage(
  client: Client,
  record: PackageRecord | undefined,
  order: PackageOrder,
  delivery: string,
  holdPayout = false,
): Promise<void> {
  if (order.saleLogMessageId) return;
  const channel = await fetchPackageLogChannel(client);
  const usernames: Record<string, string> = {};
  for (const id of new Set([
    record?.requestedBy,
    order.buyerId,
    order.gift ? order.recipientId : undefined,
  ])) {
    if (!id) continue;
    const user = await client.users.fetch(id).catch(() => undefined);
    if (user?.username) usernames[id] = user.username;
  }
  const message = await channel.send({
    ...buildPackageLogPayload(
      record,
      order,
      delivery,
      Date.now(),
      holdPayout,
      usernames,
    ),
    nonce: order.id.slice(0, 25),
    enforceNonce: true,
  });
  order.saleLogMessageId = message.id;
  order.saleLogPending = false;
  await updateStore((current) => {
    const saved = current.orders[order.id];
    if (saved)
      current.orders[order.id] = {
        ...saved,
        saleLogMessageId: message.id,
        saleLogPending: false,
      };
    return current;
  });
  console.log(
    `Package log sent: ${order.receipt ?? order.id} -> ${channel.id}/${message.id}`,
  );
}

const supporterMessages = [
  (buyer: string, title: string) =>
    `A big thank you to ${buyer} for purchasing **${title}**! Your support helps us keep Reimagined Designs growing. We hope you enjoy your package!`,
  (buyer: string, title: string) =>
    `Thank you to ${buyer} for picking up **${title}**! We appreciate your support for our designers and the community. Enjoy your purchase!`,
  (buyer: string, title: string) =>
    `Shoutout to ${buyer} for purchasing **${title}**! Every purchase helps support the work our team puts into Reimagined Designs.`,
  (buyer: string, title: string) =>
    `${buyer} just purchased **${title}**! Thanks for supporting our team and choosing Reimagined Designs. We hope you enjoy it!`,
  (buyer: string, title: string) =>
    `We appreciate ${buyer} for purchasing **${title}**! Thank you for supporting our designers and helping us bring more designs to the community.`,
];

/** Shorten a title for notification layouts. */
function notificationTitle(title: string): string {
  return title
    .replace(/\s+/g, " ")
    .trim()
    .replace(/([\\*_~`|<>])/g, "\\$1");
}

/** Build the sale notification for a package creator. */
export function buildPackerSoldPayload(record: PackageRecord) {
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Your package has been sold!"),
      new TextDisplayBuilder().setContent(
        `Your package **${notificationTitle(record.title)}** has been sold! Congratulations on your sale, and thank you for your contributions to ${config.brand.name}.`,
      ),
    );
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    allowedMentions: { parse: [] as [] },
  };
}

/** Build the supporter announcement for a completed purchase. */
export function buildSupporterPayload(
  record: PackageRecord,
  order: PackageOrder,
  celebration?: AppEmoji,
) {
  const variant =
    supporterMessages[order.supporterVariant ?? 0] ?? supporterMessages[0];
  if (!variant) throw new Error("Supporter message templates are missing.");
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${emojiMention(celebration) || "🎉"} Thank you for your purchase!`,
      ),
      new TextDisplayBuilder().setContent(
        variant(`<@${order.buyerId}>`, notificationTitle(record.title)),
      ),
    );
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    allowedMentions: { parse: [] as [] },
  };
}

/** Record which sale notifications have been sent. */
async function saveSaleNotification(
  order: PackageOrder,
  change: Pick<PackageOrder, "packerNotice" | "supporterNotice">,
): Promise<void> {
  await updateStore((current) => {
    const saved = current.orders[order.id];
    if (saved) current.orders[order.id] = { ...saved, ...change };
    return current;
  });
  Object.assign(order, change);
}

/** Notify the creator and supporter channel after delivery. */
async function sendSaleNotifications(
  client: Client,
  record: PackageRecord,
  order: PackageOrder,
): Promise<void> {
  if (
    order.saleLogHoldPayout ||
    !["delivered", "delivery-pending"].includes(order.status)
  )
    return;
  if (order.packerNotice === "pending") {
    try {
      const packer = await client.users.fetch(record.requestedBy);
      await packer.send({
        ...buildPackerSoldPayload(record),
        nonce: `packer-${order.id}`.slice(0, 25),
        enforceNonce: true,
      });
      await saveSaleNotification(order, { packerNotice: "sent" });
      console.log(
        `Package sold DM sent: ${order.receipt ?? order.id} -> ${record.requestedBy}`,
      );
    } catch (error) {
      if (Number((error as { code?: number | string })?.code) === 50007) {
        await saveSaleNotification(order, {
          packerNotice: "unavailable",
        }).catch(console.error);
      }
      console.error(
        `Package sold DM failed (${order.receipt ?? order.id}):`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  if (order.supporterNotice === "pending") {
    try {
      const channel = await client.channels.fetch(config.channels.supporters, {
        force: true,
      });
      if (
        !channel ||
        (channel.type !== ChannelType.GuildText &&
          channel.type !== ChannelType.GuildAnnouncement) ||
        channel.guildId !== config.guildId
      ) {
        throw new Error(
          `Supporters channel ${config.channels.supporters} is unavailable.`,
        );
      }
      const celebration = channel.guild.emojis.cache.find(
        (emoji) => emoji.name === "celebration" && emoji.available !== false,
      );
      await channel.send({
        ...buildSupporterPayload(
          record,
          order,
          celebration ? { id: celebration.id, name: "celebration" } : undefined,
        ),
        nonce: `supporter-${order.id}`.slice(0, 25),
        enforceNonce: true,
      });
      await saveSaleNotification(order, { supporterNotice: "sent" });
      console.log(
        `Supporter message sent: ${order.receipt ?? order.id} -> ${channel.id}`,
      );
    } catch (error) {
      console.error(
        `Supporter message pending (${order.receipt ?? order.id}):`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}

// ── Payment reconciliation and background maintenance ────────────────────────
/** Find a matching Roblox sale, excluding previously used transactions. */
async function checkOrderSale(
  order: PackageOrder,
  store: PackageStore,
): Promise<string | undefined> {
  if (!order.assetId || !order.robloxId || !order.expiresAt) return;
  return findSale({
    assetId: order.assetId,
    robloxId: order.robloxId,
    amount: order.amount,
    start: order.createdAt,
    end: order.closedAt ?? order.expiresAt,
    used: new Set([
      ...Object.values(store.orders).flatMap((item) =>
        item.transactionId ? [item.transactionId] : [],
      ),
      ...(await usedOrderTransactionIds()),
    ]),
  });
}

/** Take the payment shirt off sale and persist its closure time. */
async function retireShirt(order: PackageOrder): Promise<void> {
  if (!order.assetId || order.shirtClosed) return;
  await closeShirt(order.assetId);
  order.shirtClosed = true;
  order.closedAt = new Date().toISOString();
  await updateStore((current) => {
    current.orders[order.id] = order;
    return current;
  });
  debugEvent("package", "shirt_retired", {
    orderId: order.id,
    assetId: order.assetId,
    status: order.status,
  });
}

// Keep closed, unpaid shirts reserved for 24 hours to allow delayed sales to appear.
const salesGraceMs = 24 * 60 * 60 * 1000;

/**
 * Start periodic retries for pending sales, delivery notices, and shirt cleanup.
 * The sweep runs once at startup and every minute. It takes shirts off sale,
 * keeps retired shirts reserved during the late-sale window, and retries logs.
 * A detected late sale is delivered only if the listing is still approved.
 */
export function startPackageMaintenance(client: Client): void {
  // A sweep retries incomplete logs/notifications and reconciles late Roblox sales.
  const sweep = async () => {
    if (packageBusy) return;
    packageBusy = true;
    try {
      const store = await loadStore();
      const savedOrders = Object.values(store.orders);
      if (savedOrders.length) {
        debugEvent("package", "maintenance_started", {
          count: savedOrders.length,
        });
      }
      for (const order of savedOrders) {
        if (
          order.saleLogPending &&
          !order.saleLogMessageId &&
          ["delivered", "delivery-pending"].includes(order.status)
        ) {
          const record = await getPackage(order.packageId);
          await logPackage(
            client,
            record,
            order,
            order.saleLogDelivery ??
              (order.status === "delivered"
                ? "Sent by DM"
                : "Pending — support ticket required"),
            order.saleLogHoldPayout,
          ).catch((error) =>
            console.error(
              `Package log pending (${order.receipt ?? order.id}):`,
              error instanceof Error ? error.message : error,
            ),
          );
        }
        if (
          (order.packerNotice === "pending" ||
            order.supporterNotice === "pending") &&
          ["delivered", "delivery-pending"].includes(order.status)
        ) {
          const record = await getPackage(order.packageId);
          if (record) await sendSaleNotifications(client, record, order);
        }
        if (!order.assetId || order.payment !== "roblox") continue;
        const unpaid = ["preparing", "awaiting-payment", "retired"].includes(
          order.status,
        );
        if (
          unpaid &&
          order.status !== "retired" &&
          Date.parse(order.expiresAt ?? "") > Date.now()
        )
          continue;
        if (
          !unpaid &&
          ![
            "delivered",
            "delivery-pending",
            "paid",
            "sending",
            "cancelled",
          ].includes(order.status)
        )
          continue;
        try {
          await retireShirt(order);
          if (
            !unpaid ||
            !order.closedAt ||
            Date.now() - Date.parse(order.closedAt) < salesGraceMs
          )
            continue;
          const sale = await checkOrderSale(order, await loadStore());
          if (sale) {
            order.transactionId = sale;
            order.status = "paid";
            await updateStore((current) => {
              current.orders[order.id] = order;
              return current;
            });
            debugEvent("package", "late_sale_found", {
              orderId: order.id,
              assetId: order.assetId,
            });
            const record = await getPackage(order.packageId);
            if (record?.status === "approved") {
              await deliverOrder(client, order);
            } else {
              // A late payment on an already-sold listing must be resolved by staff, not delivered twice.
              order.receipt ??= createReceipt(await loadStore());
              order.status = "delivery-pending";
              order.saleLogPending = true;
              order.saleLogDelivery =
                "Late payment — staff reconciliation required";
              order.saleLogHoldPayout = true;
              await updateStore((current) => {
                current.orders[order.id] = order;
                return current;
              });
              await logPackage(
                client,
                record,
                order,
                "Late payment — staff reconciliation required",
                true,
              ).catch(console.error);
            }
          } else {
            order.status = "cancelled";
            await updateStore((current) => {
              current.orders[order.id] = order;
              return current;
            });
            console.log(`Expired package checkout released: ${order.id}`);
            debugEvent("package", "checkout_expired", {
              orderId: order.id,
              assetId: order.assetId,
            });
          }
        } catch (error) {
          console.error(
            `Payment shirt maintenance ${order.id} failed (error ${errorCode(error)}).`,
          );
          debugEvent("package", "maintenance_failed", {
            orderId: order.id,
            assetId: order.assetId,
            errorCode: errorCode(error),
          });
        }
      }
    } finally {
      packageBusy = false;
    }
  };
  const timer = setInterval(() => void sweep().catch(console.error), 60000);
  timer.unref();
  void sweep().catch(console.error);
}

// ── Robux credit ledger ───────────────────────────────────────────────────────
/** Validate and record a balance change in the credit ledger. */
function applyCreditChange(
  store: PackageStore,
  userId: string,
  actorId: string,
  kind: CreditEntry["kind"],
  amount: number,
  reference?: string,
): CreditEntry {
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new Error("Credit amount must be a positive whole number.");
  const before = store.credits[userId] ?? 0;
  const after =
    before + (kind === "add" || kind === "refund" ? amount : -amount);
  if (!Number.isSafeInteger(after) || after < 0)
    throw new Error("Insufficient credits or invalid balance.");
  const entry: CreditEntry = {
    id: randomBytes(12).toString("hex"),
    userId,
    actorId,
    kind,
    amount,
    before,
    after,
    createdAt: new Date().toISOString(),
    reference,
  };
  store.credits[userId] = after;
  store.creditHistory.push(entry);
  return entry;
}

/** Return a credit balance and history, including older purchases. */
export async function getCreditAccount(userId: string) {
  const store = await loadStore();
  const history = store.creditHistory.filter(
    (entry) => entry.userId === userId,
  );
  // Include old completed credit purchases from before the ledger existed, without counting new ones twice.
  const recorded = new Set(
    history
      .filter((entry) => entry.kind === "purchase")
      .map((entry) => entry.reference),
  );
  const legacyOrders = Object.values(store.orders).filter(
    (order) =>
      order.buyerId === userId &&
      order.payment === "credits" &&
      order.status === "delivered" &&
      !recorded.has(order.id),
  );
  const past =
    history.reduce(
      (total, entry) =>
        total +
        (entry.kind === "purchase"
          ? entry.amount
          : entry.kind === "refund"
            ? -entry.amount
            : 0),
      0,
    ) + legacyOrders.reduce((total, order) => total + order.amount, 0);
  return { balance: store.credits[userId] ?? 0, past, history, legacyOrders };
}

/** Apply a validated credit change and send its audit log. */
export async function changeCredits(
  client: Client,
  userId: string,
  actorId: string,
  kind: CreditEntry["kind"],
  amount: number,
  reference?: string,
): Promise<CreditEntry> {
  let entry!: CreditEntry;
  await updateStore((store) => {
    entry = applyCreditChange(store, userId, actorId, kind, amount, reference);
    return store;
  });
  await logCredit(client, entry).catch(console.error);
  return entry;
}

/** Post a credit ledger entry to the private audit channel. */
async function logCredit(client: Client, entry: CreditEntry): Promise<void> {
  const id = config.commands.creditLogChannel;
  if (!validSnowflake(id)) return;
  const channel = await client.channels.fetch(id);
  if (
    channel?.type !== ChannelType.GuildText ||
    channel.guildId !== config.guildId ||
    channel
      .permissionsFor(channel.guild.roles.everyone)
      ?.has(PermissionFlagsBits.ViewChannel)
  )
    throw new Error(
      "Credit log channel must be a private text channel in the configured guild.",
    );
  const body = `## Credit ${(entry.kind[0] ?? "").toUpperCase()}${entry.kind.slice(1)}\n**User:** <@${entry.userId}>\n**Processed by:** <@${entry.actorId}>\n**Initial amount:** ${entry.before}R$\n**Amount:** ${entry.amount}R$\n**Final amount:** ${entry.after}R$${entry.reference ? `\n**Reference:** ${entry.reference}` : ""}`;
  await channel.send({
    flags: [MessageFlags.IsComponentsV2],
    components: [
      new ContainerBuilder()
        .clearAccentColor()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(body)),
    ],
    allowedMentions: { parse: [] },
  });
}
