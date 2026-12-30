/**
 * Purpose: Services panel, order tickets, designer controls, payment and closure workflows.
 * Edit: Change message layouts in embeds/services.ts and IDs in core/serviceConfig.ts.
 * Stability: High: reservations and transcripts protect customer payments and data.
 * Data: data/serviceOrders.json.
 */
import { randomBytes, randomInt } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import {
  ActionRowBuilder,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Client,
  type Guild,
  type Interaction,
  type Message,
  type ModalSubmitInteraction,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type TextChannel,
} from "discord.js";
import { config } from "../core/config.js";
import {
  freezeTicketManagementAccess,
  managementTicketOverwrites,
  syncTicketManagementAccess,
  ticketManagementRoles,
} from "../core/ticketPermissions.js";
import { hasExternalDataDirectory, projectPath } from "../core/state.js";
import { errorCode } from "../core/debug.js";
import { ephemeralContainerReply, ephemeralContainerEdit } from "../core/ui.js";
import {
  serviceConfig,
  serviceNames,
  statusNames,
  type ServiceName,
  type ServiceStatus,
} from "../core/serviceConfig.js";
import {
  loadOrders,
  saveOrders,
  serialOrder,
  newOrderId,
  orderShirtReserved,
  type ServiceOrder,
  type OrderPayment,
  type OrderStore,
  type Onboarding,
} from "./orderStore.js";
import {
  chargedPrice,
  closeShirt,
  findSale,
  linkedRobloxId,
  minimumPackagePrice,
  shirtId,
  updateShirtPrice,
} from "./roblox.js";
import {
  servicesPayload,
  statusPayload,
  openingPayload,
  readyPayload,
  designerPayload,
  paymentPayload,
  paymentConfirmedPayload,
  completedPayload,
  orderLogPayload,
  orderTranscriptPayload,
  notice,
  isService,
  type StatusIcons,
} from "../embeds/services.js";

import {
  withShirtReservation,
  packageShirtReserved,
  freeRotationShirts,
} from "./paymentPool.js";
import { reservedMarketShirts, usedMarketTransactions } from "./marketplaceStore.js";
import { checkTranscriptLimit, createTranscript } from "../features/support.js";

const prefix = "rd:order:";
const access = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
];
const grace = 24 * 60 * 60 * 1000;
let icons: StatusIcons = {};
export const orderCommands = [
  new SlashCommandBuilder()
    .setName("servicestatus")
    .setDescription("Update a service's availability.")
    .addStringOption((o) =>
      o
        .setName("service")
        .setDescription("Service type")
        .setRequired(true)
        .addChoices(serviceNames.map((s) => ({ name: s, value: s }))),
    )
    .addStringOption((o) =>
      o
        .setName("status")
        .setDescription("New availability")
        .setRequired(true)
        .addChoices(
          statusNames.map((s) => ({
            name:
              s === "reimagined"
                ? "Reimagined+"
                : s.charAt(0).toUpperCase() + s.slice(1),
            value: s,
          })),
        ),
    )
    .toJSON(),
];

// Load the three supplied status emoji pieces, without spaces between them.
export async function syncStatusIcons(guild: Guild): Promise<void> {
  const names = (await readdir(projectPath("assets", "emojis"))).filter((f) =>
    /\.png$/i.test(f),
  );
  await guild.emojis.fetch();
  const appEmojis = guild.client.application?.emojis;
  let applicationReady = false;
  const next: StatusIcons = {};
  for (const status of statusNames) {
    try {
      const parts = serviceConfig.statusEmojiParts[status];
      if (parts.length !== 3) throw new Error("Three emoji parts required.");
      const output: string[] = [];
      for (let index = 0; index < parts.length; index++) {
        const wanted = parts[index];
        if (!wanted) throw new Error("Missing status emoji part.");
        const normalize = (s: string) => s.toLowerCase().replace(/[_-]/g, "");
        const candidate = names.find(
          (f) => normalize(f.replace(/\.png$/i, "")) === normalize(wanted),
        );
        const name = `rd_${status}_${index + 1}`;
        let emoji = guild.emojis.cache.find(
          (e) =>
            e.name === name || normalize(e.name ?? "") === normalize(wanted),
        );
        if (emoji) {
          output.push(`<:${emoji.name}:${emoji.id}>`);
          continue;
        }
        if (!candidate) throw new Error(`Missing ${wanted}.png`);
        const attachment = await readFile(
          projectPath("assets", "emojis", candidate),
        );
        // Application emojis provide a fallback when guild emoji slots are full.
        if (appEmojis) {
          if (!applicationReady) {
            try {
              await appEmojis.fetch();
              applicationReady = true;
            } catch (error) {
              console.warn("Application emoji fetch:", error);
            }
          }
          const existing = applicationReady
            ? appEmojis.cache.find((e) => e.name === name)
            : undefined;
          if (existing) {
            output.push(`<:${existing.name}:${existing.id}>`);
            continue;
          }
        }
        try {
          emoji = await guild.emojis.create({
            name,
            attachment,
            reason: "Reimagined service status",
          });
          output.push(`<:${emoji.name}:${emoji.id}>`);
        } catch (error) {
          if (!appEmojis || !applicationReady) throw error;
          const created = await appEmojis.create({ name, attachment });
          output.push(`<:${created.name}:${created.id}>`);
        }
      }
      next[status] = output.join("");
      console.log(
        `Service status ${status}: synced ${output.length} emoji pieces`,
      );
    } catch (error) {
      console.warn(
        `Service status ${status}: ${error instanceof Error ? error.message : "unavailable"}. Using text fallback.`,
      );
    }
  }
  icons = next;
}
async function publishPanel(client: Client, store: OrderStore) {
  const channel = await client.channels.fetch(config.channels.services);
  if (
    channel?.type !== ChannelType.GuildText ||
    channel.guildId !== config.guildId
  )
    throw new Error("Services channel unavailable.");
  const payload = servicesPayload();
  let existing = store.panelId
    ? await channel.messages.fetch(store.panelId).catch((e) => {
        if (Number(e.code) === 10008) return null;
        throw e;
      })
    : null;
  if (!existing && !store.panelId) {
    // Adopt only a panel created by this system; do not overwrite unrelated staff messages.
    existing =
      (await channel.messages.fetch({ limit: 50 })).find(
        (m) =>
          m.author.id === client.user?.id &&
          JSON.stringify(m.components).includes("rd:order:select"),
      ) ?? null;
  }
  if (existing && existing.author.id !== client.user?.id)
    throw new Error("Saved services panel is not owned by this bot.");
  const msg = existing
    ? await existing.edit({ ...payload, attachments: [] })
    : await channel.send(payload);
  store.panelId = msg.id;
  await saveOrders(store);
}
export async function refreshServices(client: Client): Promise<void> {
  await serialOrder(async () => publishPanel(client, await loadOrders()));
}
function memberRole(i: Pick<ButtonInteraction, "member">, id: string): boolean {
  const roles = i.member?.roles;
  return (
    !!id &&
    !!roles &&
    (Array.isArray(roles) ? roles.includes(id) : roles.cache.has(id))
  );
}
function designerAllowed(
  i: Pick<ButtonInteraction, "member">,
  order: ServiceOrder,
): boolean {
  return memberRole(i, serviceConfig.designerRoles[order.service]);
}
function employeeAllowed(
  i: Pick<ButtonInteraction, "member">,
  order: ServiceOrder,
): boolean {
  return (
    designerAllowed(i, order) ||
    memberRole(i, serviceConfig.designerRole) ||
    serviceConfig.employeeRoles.some((role) => memberRole(i, role))
  );
}
function availability(
  i: StringSelectMenuInteraction | ModalSubmitInteraction,
  store: OrderStore,
  service: ServiceName,
): string | undefined {
  const state = store.statuses[service];
  if (!state || state === "closed")
    return `${service} orders are currently closed.`;
  if (state === "reimagined" && !memberRole(i, serviceConfig.membershipRole))
    return "This service is currently limited to Reimagined+ members.";
  if (!serviceConfig.designerRoles[service])
    return "This department is not configured yet. Please contact staff.";
}
const modalField = (
  id: string,
  label: string,
  style: TextInputStyle,
  max: number,
  value?: string,
) => {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setStyle(style)
    .setRequired(true)
    .setMaxLength(max);
  if (value !== undefined) input.setValue(value);
  return new ActionRowBuilder<TextInputBuilder>().addComponents(input);
};
function onboardingModal(id: string, data?: Onboarding) {
  return new ModalBuilder()
    .setCustomId(id)
    .setTitle("Onboarding Information")
    .addComponents(
      modalField(
        "products",
        "Product(s)",
        TextInputStyle.Short,
        100,
        data?.products,
      ),
      modalField(
        "quantity",
        "Quantity",
        TextInputStyle.Short,
        5,
        data && String(data.quantity),
      ),
      modalField(
        "budget",
        "Budget (Robux)",
        TextInputStyle.Short,
        9,
        data && String(data.budget),
      ),
      modalField(
        "description",
        "Description",
        TextInputStyle.Paragraph,
        1200,
        data?.description,
      ),
    );
}
function parseOnboarding(i: ModalSubmitInteraction): Onboarding {
  const products = i.fields.getTextInputValue("products").trim();
  const description = i.fields.getTextInputValue("description").trim();
  const q = i.fields.getTextInputValue("quantity").trim();
  const b = i.fields.getTextInputValue("budget").trim();
  if (
    !products ||
    !description ||
    !/^\d+$/.test(q) ||
    !/^\d+$/.test(b) ||
    Number(q) < 1 ||
    Number(b) < 1 ||
    Number(b) > 100000000 ||
    Number(q) > 99999
  )
    throw new Error(
      "Enter a product, description, positive whole quantity and budget (up to 100,000,000 R$).",
    );
  return { products, description, quantity: Number(q), budget: Number(b) };
}
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 65) || "order";
function channelName(order: ServiceOrder) {
  const marker =
    order.status === "started"
      ? "🟢"
      : order.status === "hold" || order.status === "closed"
        ? "⚪"
        : order.status === "completed"
          ? "🔵"
          : "🔴";
  return order.designer
    ? `${marker}-${slug(order.designerName || "designer")}`
    : `${marker}-${slug(order.products).slice(0, 45)}-${slug(order.ownerName).slice(0, 35)}`;
}
// Discord can rate-limit channel renames for minutes. Names are cosmetic;
// keep the latest desired name and never hold the checkout queue on a rename.
const pendingNames = new Map<string, string>();
export function queueOrderRename(
  channel: TextChannel,
  order: ServiceOrder,
): void {
  const desired = channelName(order);
  if (pendingNames.has(channel.id)) {
    pendingNames.set(channel.id, desired);
    return;
  }
  if (channel.name === desired) return;
  pendingNames.set(channel.id, desired);
  void (async () => {
    let target = desired;
    let applied = channel.name;
    while (true) {
      try {
        if (applied !== target) {
          await channel.setName(target);
          applied = target;
        }
      } catch (error) {
        console.warn(`Order rename ${channel.id}: ${errorCode(error)}`);
      }
      const latest = pendingNames.get(channel.id);
      if (!latest || latest === target) break;
      target = latest;
    }
    pendingNames.delete(channel.id);
  })();
}
async function orderChannel(
  client: Client,
  order: ServiceOrder,
): Promise<TextChannel> {
  if (!order.channelId) throw new Error("Order channel missing.");
  const channel = await client.channels.fetch(order.channelId);
  if (
    channel?.type !== ChannelType.GuildText ||
    channel.guildId !== config.guildId
  )
    throw new Error("Order channel unavailable.");
  return channel;
}
/** Upgrade existing active order tickets without changing claim ownership or state. */
export async function syncOrderManagementAccess(client: Client): Promise<void> {
  await serialOrder(async () => {
    const store = await loadOrders();
    for (const order of Object.values(store.orders)) {
      if (!order.channelId || order.closure || order.status === "closed")
        continue;
      try {
        const channel = await orderChannel(client, order);
        if (channel.parentId === serviceConfig.categories[order.service])
          await syncTicketManagementAccess(channel);
      } catch (error) {
        console.warn(
          `Order management permissions ${order.id}:`,
          errorCode(error),
        );
      }
    }
  });
}
async function editOpening(channel: TextChannel, order: ServiceOrder) {
  const payload = openingPayload(order);
  if (order.openingId) {
    const msg = await channel.messages.fetch(order.openingId).catch((e) => {
      if (Number(e.code) === 10008) return null;
      throw e;
    });
    if (msg) {
      await msg.edit({ ...payload, attachments: [] });
      return;
    }
  }
  order.openingId = (await channel.send(payload)).id;
}
async function advanceOnboarding(
  channel: TextChannel,
  store: OrderStore,
  order: ServiceOrder,
) {
  if (
    order.closure ||
    order.status !== "onboarding" ||
    !order.confirmed ||
    !order.referenceReceived
  )
    return;
  const role = serviceConfig.designerRoles[order.service];
  if (!role || !(await channel.guild.roles.fetch(role)))
    throw new Error("Designer role unavailable.");
  await channel.permissionOverwrites.edit(order.owner, { SendMessages: true });
  await channel.permissionOverwrites.edit(role, {
    ViewChannel: true,
    ReadMessageHistory: true,
    SendMessages: false,
    SendMessagesInThreads: false,
  });
  order.status = "ready";
  await saveOrders(store);
  await editOpening(channel, order).catch((e) =>
    console.warn("Order onboarding panel:", e),
  );
  await notifyReady(channel, store, order);
}
async function notifyReady(
  channel: TextChannel,
  store: OrderStore,
  order: ServiceOrder,
) {
  if (order.readyMessageId) return;
  order.readyMessageId = (
    await channel.send(
      readyPayload(order, serviceConfig.designerRoles[order.service]),
    )
  ).id;
  await saveOrders(store);
}
async function createOrder(
  i: ModalSubmitInteraction,
  service: ServiceName,
  data: Onboarding,
  store: OrderStore,
) {
  const reason = availability(i, store, service);
  if (reason) throw new Error(reason);
  const guild = i.guild!;
  const previous = Object.values(store.orders).find(
    (o) =>
      o.owner === i.user.id && o.service === service && o.status !== "closed",
  );
  if (previous) {
    const old = previous.channelId
      ? await guild.channels.fetch(previous.channelId).catch((e) => {
          if (Number(e.code) === 10003) return null;
          throw e;
        })
      : (await guild.channels.fetch()).find(
          (c) =>
            c?.type === ChannelType.GuildText &&
            c.topic === `Reimagined order ${previous.id}`,
        );
    if (old)
      throw new Error(
        `You already have an order for this service: <#${old.id}>.`,
      );
    if (previous.payments.length)
      throw new Error(
        "A prior order has payment records. Contact staff before opening a replacement.",
      );
    previous.status = "closed";
    await saveOrders(store);
  }
  const category = await guild.channels.fetch(
    serviceConfig.categories[service],
  );
  const role = await guild.roles.fetch(serviceConfig.designerRoles[service]);
  if (category?.type !== ChannelType.GuildCategory || !role)
    throw new Error("Service category or designer role is unavailable.");
  const order: ServiceOrder = {
    ...data,
    id: newOrderId(store),
    service,
    owner: i.user.id,
    ownerName: i.user.username,
    createdAt: Date.now(),
    status: "creating",
    confirmed: false,
    referenceReceived: false,
    payments: [],
  };
  store.orders[order.id] = order;
  await saveOrders(store);
  const channel = await guild.channels.create({
    name: channelName(order),
    type: ChannelType.GuildText,
    parent: category.id,
    topic: `Reimagined order ${order.id}`,
    permissionOverwrites: [
      { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: order.owner,
        allow: [...access, PermissionFlagsBits.SendMessagesInThreads],
        deny: [
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.CreatePublicThreads,
          PermissionFlagsBits.CreatePrivateThreads,
        ],
      },
      {
        id: role.id,
        deny: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.SendMessagesInThreads,
        ],
      },
      ...managementTicketOverwrites(),
      ...serviceConfig.employeeRoles
        .filter(
          (id) =>
            id !== role.id &&
            id !== guild.id &&
            !ticketManagementRoles.includes(id),
        )
        .map((id) => ({
          id,
          allow: access,
          deny: [
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.SendMessagesInThreads,
          ],
        })),
      {
        id: i.client.user.id,
        allow: [
          ...access,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.SendMessagesInThreads,
          PermissionFlagsBits.ManageChannels,
          PermissionFlagsBits.ManageMessages,
          PermissionFlagsBits.ManageThreads,
          PermissionFlagsBits.CreatePublicThreads,
          PermissionFlagsBits.ManageRoles,
        ],
      },
    ],
  });
  order.channelId = channel.id;
  await saveOrders(store);
  try {
    const thread = await channel.threads.create({
      name: "references",
      type: ChannelType.PublicThread,
      autoArchiveDuration: 1440,
      reason: `References for order ${order.id}`,
    });
    order.threadId = thread.id;
    order.status = "onboarding";
    await saveOrders(store);
    await thread.send({
      content:
        "Upload your reference images here. Once your onboarding is confirmed, our designers will be notified.",
      allowedMentions: { parse: [] },
    });
    await editOpening(channel, order);
    await saveOrders(store);
  } catch (error) {
    // No money is involved yet; clean up a partially-created ticket only if deletion succeeds.
    try {
      await channel.delete("Incomplete order creation");
      order.status = "closed";
      await saveOrders(store);
    } catch {
      console.error(
        `Incomplete order ${order.id}; staff must inspect channel ${channel.id}.`,
      );
    }
    throw error;
  }
  await i.editReply(
    ephemeralContainerEdit({
      title: "Order Created",
      body: `Your order is ready: <#${channel.id}>. Confirm onboarding and upload your references to continue.`,
    }),
  );
}
async function updateDesignerPanel(channel: TextChannel, order: ServiceOrder) {
  if (!order.designerMessageId) return;
  const msg = await channel.messages
    .fetch(order.designerMessageId)
    .catch((e) => {
      if (Number(e.code) === 10008) return null;
      throw e;
    });
  if (msg) await msg.edit({ ...designerPayload(order), attachments: [] });
}
async function claim(
  i: ButtonInteraction,
  store: OrderStore,
  order: ServiceOrder,
  channel: TextChannel,
) {
  if (!designerAllowed(i, order) || order.owner === i.user.id)
    throw new Error(
      "Only a designer from this department may claim this order.",
    );
  if (order.status !== "ready" || order.designer)
    throw new Error("This order is not available to claim.");
  await syncTicketManagementAccess(channel);
  await channel.permissionOverwrites.edit(i.user.id, {
    ViewChannel: true,
    SendMessages: true,
    SendMessagesInThreads: true,
    ReadMessageHistory: true,
    AttachFiles: true,
    EmbedLinks: true,
  });
  order.designer = i.user.id;
  order.designerName = i.user.username;
  order.status = "claimed";
  await saveOrders(store);
  queueOrderRename(channel, order);
  if (order.readyMessageId)
    await channel.messages
      .edit(order.readyMessageId, {
        ...readyPayload(order, serviceConfig.designerRoles[order.service]),
        allowedMentions: { parse: [] },
      })
      .catch(console.warn);
  const message = await channel.send(designerPayload(order));
  order.designerMessageId = message.id;
  await saveOrders(store);
  await message.pin().catch((e) => console.warn("Order panel pin:", e));
}
async function privateLogChannel(client: Client) {
  if (!serviceConfig.logChannel)
    throw new Error("Configure order logChannel in serviceConfig.ts first.");
  const channel = await client.channels.fetch(serviceConfig.logChannel);
  if (
    channel?.type !== ChannelType.GuildText ||
    channel.guildId !== config.guildId ||
    channel
      .permissionsFor(channel.guild.roles.everyone)
      ?.has(PermissionFlagsBits.ViewChannel) !== false
  )
    throw new Error(
      "Order log channel must be a private text channel in this server.",
    );
  return channel;
}
async function logOrder(
  client: Client,
  store: OrderStore,
  order: ServiceOrder,
) {
  if (order.logMessageId) return;
  if (
    !order.paidPaymentId ||
    !(
      order.status === "completed" ||
      (order.status === "closed" && order.completedAt)
    ) ||
    !order.designer
  )
    throw new Error("Only completed, verified orders can be logged.");
  const payment = order.payments.find((p) => p.id === order.paidPaymentId);
  if (!payment?.transactionId) throw new Error("Verified transaction missing.");
  const channel = await privateLogChannel(client);
  // Recover a log posted immediately before a restart. Match the exact order ID.
  const recent = await channel.messages.fetch({ limit: 100 });
  const old = recent.find(
    (m) =>
      m.author.id === client.user?.id &&
      JSON.stringify(m.components).includes(`**Order ID:** ${order.id}\\n`),
  );
  const msg =
    old ??
    (await channel.send(
      orderLogPayload(
        order,
        payment,
        order.designerName || order.designer,
        order.ownerName,
      ),
    ));
  order.logMessageId = msg.id;
  await saveOrders(store);
  if (order.completedMessageId && !order.closure && order.status !== "closed") {
    const target = await orderChannel(client, order);
    await target.messages
      .edit(order.completedMessageId, completedPayload(order))
      .catch(console.warn);
  }
}
async function completeOrder(
  client: Client,
  store: OrderStore,
  order: ServiceOrder,
  channel: TextChannel,
) {
  if (!order.paidPaymentId)
    throw new Error(
      "The customer's payment must be verified before completing the order.",
    );
  if (order.status === "closed") throw new Error("This order is closed.");
  if (order.status !== "completed") {
    order.status = "completed";
    order.completedAt = Date.now();
    await saveOrders(store);
  }
  queueOrderRename(channel, order);
  await updateDesignerPanel(channel, order).catch(console.warn);
  if (!order.completedMessageId) {
    order.completedMessageId = (await channel.send(completedPayload(order))).id;
    await saveOrders(store);
  }
  await logOrder(client, store, order);
}
export function assertCanClose(
  i: Pick<ButtonInteraction, "member" | "user">,
  order: ServiceOrder,
) {
  if (
    order.owner === i.user.id ||
    (order.designer ? i.user.id !== order.designer : !employeeAllowed(i, order))
  )
    throw new Error("Only authorized staff can close this order.");
  if (order.status === "closed")
    throw new Error("This order is already closed.");
}
// Closing an order is not a payment cancellation or a refund. Retain every
// reservation until the normal Roblox reconciliation can safely release it.
export function markOrderClosing(
  order: ServiceOrder,
  closer: string,
  reason: string,
) {
  if (!order.closure) {
    if (!reason.trim() || reason.trim().length > 500)
      throw new Error("Enter a closure reason of 1–500 characters.");
    order.closure = { closer, reason: reason.trim(), closedAt: Date.now() };
  }
  for (const payment of order.payments) {
    if (payment.state === "preparing" || payment.state === "active")
      payment.state = "retired";
  }
}
async function privateTranscriptChannel(client: Client) {
  const log = await client.channels.fetch(serviceConfig.transcriptChannel);
  if (
    log?.type !== ChannelType.GuildText ||
    log.guildId !== config.guildId ||
    log
      .permissionsFor(log.guild.roles.everyone)
      ?.has(PermissionFlagsBits.ViewChannel) !== false
  )
    throw new Error(
      "The transcript log channel must exist and be private. The order has been retained.",
    );
  return log;
}
async function closeOrder(
  i: ButtonInteraction | ModalSubmitInteraction,
  store: OrderStore,
  order: ServiceOrder,
  channel: TextChannel,
  reason?: string,
) {
  assertCanClose(i, order);
  markOrderClosing(order, i.user.id, reason ?? "");
  await saveOrders(store);
  try {
    await finishOrderClosure(i.client, store, order, channel);
    await i
      .editReply(
        ephemeralContainerEdit({
          body: `Order **${order.id}** closed. Transcript saved${order.closure?.dmFailed ? " in the staff log (customer DMs closed)" : " and sent to the customer"}.`,
        }),
      )
      .catch(console.warn);
  } catch (error) {
    console.error(`Order closure ${order.id} queued:`, errorCode(error));
    await i
      .editReply(
        ephemeralContainerEdit({
          body: "Closure queued. The ticket is retained until its transcripts and staff log are saved. The bot will retry automatically; staff can also retry Close.",
        }),
      )
      .catch(console.warn);
  }
}
export async function finishOrderClosure(
  client: Client,
  store: OrderStore,
  order: ServiceOrder,
  channel: TextChannel,
  deps = {
    save: saveOrders,
    transcript: createTranscript,
    checkLimit: checkTranscriptLimit,
  },
) {
  const closure = order.closure;
  if (!closure || !client.user) throw new Error("Closure is not ready.");
  const botId = client.user.id;
  const log = await privateTranscriptChannel(client);
  // Disable old checkout controls without waiting for Roblox price changes.
  for (const payment of order.payments) {
    if (payment.panelDisabled) continue;
    try {
      const message = await findPaymentPanel(channel, order, payment);
      if (message) await message.edit({ ...paymentPayload(order, payment), attachments: [] });
      payment.panelDisabled = true;
      await deps.save(store);
    } catch (error) {
      console.warn(
        `Order ${order.id}: could not disable payment panel:`,
        errorCode(error),
      );
    }
  }
  // Freeze the order before capturing history, and keep it available to staff if any step fails.
  await channel.permissionOverwrites.edit(order.owner, {
    SendMessages: false,
    SendMessagesInThreads: false,
  });
  if (order.designer)
    await channel.permissionOverwrites.edit(order.designer, {
      SendMessages: false,
      SendMessagesInThreads: false,
    });
  const role = serviceConfig.designerRoles[order.service];
  await channel.permissionOverwrites.edit(role, {
    SendMessages: false,
    SendMessagesInThreads: false,
  });
  await freezeTicketManagementAccess(channel);
  let thread;
  if (order.threadId) {
    thread = await channel.guild.channels.fetch(order.threadId);
    if (!thread?.isThread() || thread.parentId !== channel.id)
      throw new Error(
        "References thread unavailable. The order has been retained for staff review.",
      );
    if (!thread.locked) await thread.setLocked(true);
    if (!thread.archived) await thread.setArchived(true);
  }
  if (!closure.transcript) {
    await deps.checkLimit(channel);
    closure.transcript = await deps.transcript(
      { id: `order-${order.id}`, channelId: channel.id },
      botId,
      channel.id,
    );
    await deps.save(store);
  }
  // The reference thread is a separate Discord channel; preserve it before deleting the parent.
  if (thread && !closure.referencesTranscript) {
    await deps.checkLimit(thread);
    closure.referencesTranscript = await deps.transcript(
      { id: `order-${order.id}-references`, channelId: thread.id },
      botId,
      thread.id,
    );
    await deps.save(store);
  }
  if (!closure.logMessageId) {
    const recent = await log.messages.fetch({ limit: 100 });
    const existing = recent.find(
      (m) =>
        m.author.id === botId &&
        JSON.stringify(m.components).includes(`**Order #:** ${order.id}\\n`) &&
        JSON.stringify(m.components).includes("## Order Closed"),
    );
    closure.logMessageId = (
      existing ?? (await log.send(orderTranscriptPayload(order, true)))
    ).id;
    await deps.save(store);
  }
  if (!closure.dmSent && !closure.dmFailed) {
    try {
      const customer = await client.users.fetch(order.owner);
      await customer.send(orderTranscriptPayload(order));
      closure.dmSent = true;
    } catch (error) {
      // Closed DMs are recoverable via the private staff log. Other failures should be retried.
      if (Number((error as { code?: number }).code) !== 50007) throw error;
      closure.dmFailed = true;
    }
    await deps.save(store);
  }
  if (closure.dmFailed)
    console.warn(
      `Order ${order.id}: customer DMs closed; transcript is in staff log ${closure.logMessageId}.`,
    );
  await channel.delete(
    `Order ${order.id} closed after transcript preservation`,
  );
  order.status = "closed";
  for (const payment of order.payments) payment.panelDisabled = true;
  await deps.save(store);
}

// Both checkout systems use the configured group shirts. A shared lock guards selection and durable reservation.
type PackagePayment = {
  assetId?: string;
  transactionId?: string;
  status?: string;
  shirtClosed?: boolean;
};
async function packagePayments(): Promise<PackagePayment[]> {
  try {
    const data = JSON.parse(
      await readFile(projectPath("data", "packages.json"), "utf8"),
    ) as {
      orders?: Record<string, PackagePayment>;
    };
    return Object.values(data.orders ?? {});
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      !hasExternalDataDirectory
    )
      return [];
    throw error;
  }
}
async function preparePayment(
  client: Client,
  store: OrderStore,
  order: ServiceOrder,
  price: number,
): Promise<OrderPayment> {
  if (
    !order.designer ||
    ["completed", "closed"].includes(order.status) ||
    order.paidPaymentId
  )
    throw new Error("This order cannot accept another payment.");
  await privateLogChannel(client); // Fail before collecting funds if the log is unavailable.
  // A failed price update leaves a durable preparing reservation. Recover it, not a new shirt.
  const existing = order.payments.find(
    (p) => p.state === "active" || p.state === "preparing",
  );
  if (existing) {
    if (await verifyPayment(client, store, order))
      throw new Error(
        "The customer's existing payment has been verified. Do not charge again.",
      );
    if (
      existing.state === "active" &&
      !existing.closedAt &&
      Date.parse(existing.expiresAt) > Date.now()
    ) {
      if (existing.price !== price)
        throw new Error(
          `A payment for ${existing.price} R$ is already active. Use its buttons or wait for expiration.`,
        );
      return existing; // publishPaymentPanel recovers a missing panel without creating a new charge.
    }
    if (
      existing.state === "preparing" &&
      !existing.closedAt &&
      existing.price === price &&
      Date.parse(existing.expiresAt) > Date.now()
    ) {
      return withShirtReservation(async () => {
        await updateShirtPrice(existing.assetId, existing.charged);
        existing.state = "active";
        existing.expiresAt = new Date(Date.now() + 3600000).toISOString();
        await saveOrders(store);
        return existing;
      });
    }
    // Retire and verify the old shirt before permitting a different price. The old reservation
    // stays blocked across both systems for the reconciliation grace period.
    await stopPayment(client, store, order, existing);
    existing.state = "retired";
    await saveOrders(store);
    if (await verifyPayment(client, store, order))
      throw new Error(
        "The customer's existing payment has been verified. Do not charge again.",
      );
  }
  // Reconcile other retired reservations before starting a new charge.
  if (await verifyPayment(client, store, order))
    throw new Error("The customer has already paid. Do not charge again.");
  return withShirtReservation(async () => {
    const old = await packagePayments();
    const reserved = new Set(
      Object.values(store.orders).flatMap((o) =>
        o.payments.filter(orderShirtReserved).map((p) => p.assetId),
      ),
    );
    for (const payment of old)
      if (payment.assetId && packageShirtReserved(payment))
        reserved.add(payment.assetId);
    for (const id of await reservedMarketShirts()) reserved.add(id);
    const candidates = freeRotationShirts(
      serviceConfig.paymentShirtUrls,
      reserved,
    );
    if (!candidates.length)
      throw new Error(
        "No rotation shirts are available. Wait for an existing package or order payment to finish.",
      );
    const robloxId = await linkedRobloxId(order.owner);
    const selected = candidates[randomInt(candidates.length)];
    if (!selected) throw new Error("No available shirt.");
    const url = selected;
    const assetId = shirtId(url);
    if (!assetId) throw new Error("Invalid rotation shirt URL.");
    const charge = chargedPrice(price);
    const now = Date.now();
    const payment: OrderPayment = {
      id: randomBytes(8).toString("hex"),
      assetId,
      url,
      robloxId,
      price,
      charged: charge,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 3600000).toISOString(),
      state: "preparing",
    };
    order.payments.push(payment);
    order.status = "payment";
    await saveOrders(store);
    await updateShirtPrice(assetId, payment.charged);
    payment.state = "active";
    payment.expiresAt = new Date(Date.now() + 3600000).toISOString();
    await saveOrders(store);
    return payment;
  });
}
async function findPaymentPanel(
  channel: TextChannel,
  order: ServiceOrder,
  payment: OrderPayment,
) {
  if (payment.messageId)
    return channel.messages.fetch(payment.messageId).catch((e) => {
      if (Number(e.code) === 10008) return null;
      throw e;
    });
  return (
    (await channel.messages.fetch({ limit: 100 })).find(
      (m) =>
        m.author.id === channel.client.user?.id &&
        JSON.stringify(m.components).includes(
          `rd:order:paid:${order.id}:${payment.id}`,
        ),
    ) ?? null
  );
}
async function publishPaymentPanel(
  channel: TextChannel,
  store: OrderStore,
  order: ServiceOrder,
  payment: OrderPayment,
) {
  if (
    payment.state !== "active" ||
    payment.closedAt ||
    order.paidPaymentId ||
    Date.parse(payment.expiresAt) <= Date.now()
  )
    return;
  const existing = await findPaymentPanel(channel, order, payment);
  const msg = existing ?? (await channel.send(paymentPayload(order, payment)));
  payment.messageId = msg.id;
  await saveOrders(store);
}
async function stopPayment(
  client: Client,
  store: OrderStore,
  order: ServiceOrder,
  payment: OrderPayment,
) {
  if (!payment.closedAt) {
    await closeShirt(payment.assetId);
    payment.closedAt = new Date().toISOString();
    await saveOrders(store);
  }
  if (!payment.panelDisabled) {
    const channel =
      order.status === "closed"
        ? null
        : await orderChannel(client, order).catch((e) => {
            if (Number(e.code) === 10003) return null;
            throw e;
          });
    const msg = channel
      ? await findPaymentPanel(channel, order, payment)
      : null;
    if (msg) await msg.edit({ ...paymentPayload(order, payment), attachments: [] });
    payment.panelDisabled = true;
    await saveOrders(store);
  }
}
async function notifyPayment(
  client: Client,
  store: OrderStore,
  order: ServiceOrder,
) {
  if (
    !order.paidPaymentId ||
    order.paymentConfirmedMessageId ||
    order.status === "closed" ||
    order.closure
  )
    return;
  const channel = await orderChannel(client, order);
  const msg = await channel.send(paymentConfirmedPayload(order));
  order.paymentConfirmedMessageId = msg.id;
  await saveOrders(store);
}
async function checkPayment(
  store: OrderStore,
  payment: OrderPayment,
): Promise<string | undefined> {
  if (payment.transactionId) return payment.transactionId;
  const used = new Set([
    ...Object.values(store.orders).flatMap((o) =>
      o.payments.flatMap((p) => (p.transactionId ? [p.transactionId] : [])),
    ),
    ...(await packagePayments()).flatMap((p) =>
      p.transactionId ? [p.transactionId] : [],
    ),
    ...(await usedMarketTransactions()),
  ]);
  return findSale({
    assetId: payment.assetId,
    robloxId: payment.robloxId,
    amount: payment.charged,
    start: payment.createdAt,
    end:
      payment.closedAt ??
      new Date(
        Math.min(Date.now(), Date.parse(payment.expiresAt)),
      ).toISOString(),
    used,
  });
}
async function recordPayment(
  client: Client,
  store: OrderStore,
  order: ServiceOrder,
  payment: OrderPayment,
  sale: string,
) {
  payment.transactionId = sale;
  payment.state = "paid";
  if (order.closure || order.status === "closed") {
    // A late payment must never reopen an order or trigger designer earnings.
    if (!order.paidPaymentId) order.paidPaymentId = payment.id;
    await saveOrders(store);
    return;
  }
  if (order.paidPaymentId && order.paidPaymentId !== payment.id) {
    await saveOrders(store);
    await stopPayment(client, store, order, payment).catch(console.error);
    console.error(
      `Order ${order.id}: additional verified payment ${payment.id}; staff reconciliation required.`,
    );
    const log = await privateLogChannel(client);
    await log.send(
      notice(
        "Duplicate Order Payment – Staff Review",
        `Order **${order.id}** has another verified payment (${payment.charged} R$). Do not pay out twice. Review the stored transaction before refunding.`,
      ),
    );
    return;
  }
  order.paidPaymentId = payment.id;
  order.status = "claimed";
  await saveOrders(store);
  await stopPayment(client, store, order, payment).catch((e) =>
    console.error("Order paid shirt still reserved:", e),
  );
  for (const other of order.payments)
    if (
      other.id !== payment.id &&
      ["active", "preparing"].includes(other.state)
    ) {
      await stopPayment(client, store, order, other).catch(console.error);
      other.state = "retired";
      await saveOrders(store);
    }
  await notifyPayment(client, store, order);
  const channel = await orderChannel(client, order);
  await updateDesignerPanel(channel, order).catch(console.warn);
}
async function verifyPayment(
  client: Client,
  store: OrderStore,
  order: ServiceOrder,
): Promise<boolean> {
  if (order.paidPaymentId) return true;
  for (const payment of order.payments) {
    if (payment.state === "released" || payment.transactionId) continue;
    const sale = await checkPayment(store, payment);
    if (sale) {
      await recordPayment(client, store, order, payment, sale);
      return true;
    }
  }
  return false;
}

export function isOrderInteraction(i: Interaction): boolean {
  return i.isChatInputCommand()
    ? i.commandName === "servicestatus"
    : (i.isButton() || i.isStringSelectMenu() || i.isModalSubmit()) &&
        i.customId.startsWith(prefix);
}
export async function handleOrderInteraction(i: Interaction): Promise<void> {
  if (i.guildId !== config.guildId) return;
  if (i.isChatInputCommand()) {
    const roles = i.member?.roles;
    const executive =
      !!roles &&
      (Array.isArray(roles)
        ? roles.includes(config.roles.executive)
        : roles.cache.has(config.roles.executive));
    if (!executive) {
      await i.reply(
        ephemeralContainerReply({
          body: "Only Executives can change service statuses.",
        }),
      );
      return;
    }
    const service = i.options.getString("service", true);
    const status = i.options.getString("status", true) as ServiceStatus;
    if (!isService(service) || !statusNames.includes(status)) {
      await i.reply(
        ephemeralContainerReply({ body: "Invalid service or status." }),
      );
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await serialOrder(async () => {
      const store = await loadOrders();
      store.statuses[service] = status;
      await saveOrders(store);
      await publishPanel(i.client, store);
    });
    await i.editReply(
      ephemeralContainerEdit({
        title: "Service Status Updated",
        body: `**${service}** is now **${status === "reimagined" ? "Reimagined+" : status}**.`,
      }),
    );
    return;
  }
  if (i.isStringSelectMenu() && i.customId === `${prefix}select`) {
    const service = i.values[0];
    if (!service || !isService(service)) return;
    const reason = availability(i, await loadOrders(), service);
    if (reason) {
      await i.reply(ephemeralContainerReply({ body: reason }));
      return;
    }
    await i.showModal(onboardingModal(`${prefix}new:${service}`));
    return;
  }
  if (i.isModalSubmit()) {
    const [, , action, id = ""] = i.customId.split(":");
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await serialOrder(async () => {
      try {
        const store = await loadOrders();
        if (action === "closeform") {
          const order = store.orders[id];
          if (!order || order.channelId !== i.channelId)
            throw new Error("This order is unavailable.");
          await closeOrder(
            i,
            store,
            order,
            await orderChannel(i.client, order),
            i.fields.getTextInputValue("reason"),
          );
          return;
        }
        const data = parseOnboarding(i);
        if (action === "new" && isService(id)) {
          await createOrder(i, id, data, store);
          return;
        }
        const order = store.orders[id];
        if (
          action !== "editform" ||
          !order ||
          order.owner !== i.user.id ||
          order.channelId !== i.channelId ||
          order.status !== "onboarding" ||
          order.closure
        )
          throw new Error("Only the customer can edit unconfirmed onboarding.");
        Object.assign(order, data);
        order.confirmed = false;
        await saveOrders(store);
        const channel = await orderChannel(i.client, order);
        await editOpening(channel, order);
        await saveOrders(store);
        await i.editReply(
          ephemeralContainerEdit({
            body: "Your onboarding details have been updated. Please confirm them again.",
          }),
        );
      } catch (error) {
        console.error("Order form:", error);
        await i.editReply(
          ephemeralContainerEdit({
            body:
              error instanceof Error
                ? error.message
                : "Unable to save onboarding.",
          }),
        );
      }
    });
    return;
  }
  if (!i.isButton()) return;
  const [, , action, id = "", value = ""] = i.customId.split(":");
  if (action === "status") {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const state = await loadOrders();
    const payload = statusPayload(state.statuses, icons);
    await i.editReply({ ...payload, flags: MessageFlags.IsComponentsV2 });
    return;
  }
  if (action === "agreement" || action === "pricing") {
    await i.reply(
      ephemeralContainerReply({
        title: action === "agreement" ? "Order Agreement" : "Pricing",
        body: "This information is being prepared. Please contact support if you have any questions.",
      }),
    );
    return;
  }
  if (action === "edit") {
    const order = (await loadOrders()).orders[id];
    if (
      !order ||
      order.owner !== i.user.id ||
      order.channelId !== i.channelId ||
      order.status !== "onboarding" ||
      order.closure
    ) {
      await i.reply(
        ephemeralContainerReply({
          body: "Only the customer can edit onboarding before it is complete.",
        }),
      );
      return;
    }
    await i.showModal(onboardingModal(`${prefix}editform:${id}`, order));
    return;
  }
  if (action === "close") {
    const order = (await loadOrders()).orders[id];
    try {
      if (!order || order.channelId !== i.channelId)
        throw new Error("This order is unavailable.");
      assertCanClose(i, order);
      if (!order.closure) {
        await i.showModal(
          new ModalBuilder()
            .setCustomId(`${prefix}closeform:${id}`)
            .setTitle("Close Order")
            .addComponents(
              modalField(
                "reason",
                "Reason for closure",
                TextInputStyle.Paragraph,
                500,
              ),
            ),
        );
        return;
      }
    } catch (error) {
      await i.reply(
        ephemeralContainerReply({
          body:
            error instanceof Error ? error.message : "Unable to close order.",
        }),
      );
      return;
    }
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  await serialOrder(async () => {
    try {
      const store = await loadOrders();
      const order = store.orders[id];
      if (
        !order ||
        order.channelId !== i.channelId ||
        order.status === "closed"
      )
        throw new Error("This order is unavailable.");
      if (order.closure && action !== "close")
        throw new Error("This order is closing. Retry Close if needed.");
      const channel = await orderChannel(i.client, order);
      let response = "Done.";
      if (action === "confirm") {
        if (order.owner !== i.user.id || order.status !== "onboarding")
          throw new Error("Only the customer can confirm onboarding.");
        order.confirmed = true;
        await saveOrders(store);
        await editOpening(channel, order);
        await saveOrders(store);
        await advanceOnboarding(channel, store, order);
        response = order.referenceReceived
          ? "Onboarding completed."
          : "Onboarding confirmed. Upload your reference images in the References thread to continue.";
      } else if (action === "claim") {
        await claim(i, store, order, channel);
        response = "Order claimed.";
      } else if (action === "close") {
        await closeOrder(i, store, order, channel);
        return;
      } else if (action === "paid" || action === "swap") {
        if (i.user.id !== order.owner)
          throw new Error(
            "Only the customer can verify or swap the payment item.",
          );
        const payment = order.payments.find((p) => p.id === value);
        if (!payment) throw new Error("Payment reservation not found.");
        if (await verifyPayment(i.client, store, order))
          response = "Payment verified.";
        else if (action === "paid")
          response =
            "No matching Roblox sale yet. If you have paid, wait at least 30 seconds for the transaction to appear and try again. Do not pay twice.";
        else {
          if (
            payment.state !== "active" ||
            Date.parse(payment.expiresAt) <= Date.now()
          )
            throw new Error(
              "This payment is no longer active. Contact your designer.",
            );
          await stopPayment(i.client, store, order, payment);
          payment.state = "retired";
          await saveOrders(store);
          if (await verifyPayment(i.client, store, order))
            response = "Payment verified on the previous item.";
          else {
            const replacement = await preparePayment(
              i.client,
              store,
              order,
              payment.price,
            );
            await publishPaymentPanel(channel, store, order, replacement);
            response =
              "A replacement item has been posted. Do not use the old link.";
          }
        }
        if (i.message.author.id === i.client.user.id)
          await i.message
            .edit(paymentPayload(order, payment))
            .catch(console.warn);
      } else {
        if (order.designer !== i.user.id)
          throw new Error("Only the assigned designer can use these controls.");
        if (action === "log") {
          await logOrder(i.client, store, order);
          response = "Order logged.";
        } else if (action === "state") {
          if (value === "completed") {
            await completeOrder(i.client, store, order, channel);
            response = "Order completed and logged.";
          } else {
            if (
              order.status === "completed" ||
              !["started", "hold", "payment"].includes(value)
            )
              throw new Error("Invalid order status change.");
            order.status = value as "started" | "hold" | "payment";
            await saveOrders(store);
            queueOrderRename(channel, order);
            await updateDesignerPanel(channel, order);
            response =
              value === "payment"
                ? "Payment Required status set. Use -pr <amount> to create the payment."
                : `Order status updated to ${value === "hold" ? "On Hold" : "Started"}.`;
          }
        } else throw new Error("Unknown order action.");
      }
      await i.editReply(ephemeralContainerEdit({ body: response }));
    } catch (error) {
      console.error("Order interaction:", error);
      await i.editReply(
        ephemeralContainerEdit({
          body:
            error instanceof Error ? error.message : "Unable to process order.",
        }),
      );
    }
  });
}
// Avoid silently queuing repeated payment commands while a request is running.
const runningOrderCommands = new Set<string>();
const commandNotice = (title: string, body: string) => notice(title, body, false);

export async function handleOrderMessage(
  message: Message,
  readOrders: typeof loadOrders = loadOrders,
): Promise<boolean> {
  if (message.author.bot || message.guildId !== config.guildId) return false;
  const closeCommand = /^-close(?:\s+([\s\S]+))?$/i.exec(
    message.content.trim(),
  );
  if (closeCommand) {
    const current = Object.values((await readOrders()).orders).find(
      (order) =>
        order.channelId === message.channelId && order.status !== "closed",
    );
    if (!current || !message.channel.isSendable()) return false;
    const actor = { user: message.author, member: message.member };
    try {
      assertCanClose(actor, current);
      const reason = (closeCommand[1] ?? "").trim();
      if (!current.closure && (!reason || reason.length > 500))
        throw new Error("Usage: -close <reason (1–500 characters)>.");
      await message.channel.send(
        commandNotice(
          "Order",
          "Closure requested. The transcript will be saved before the channel is removed.",
        ),
      );
      await serialOrder(async () => {
        const store = await readOrders();
        const order = store.orders[current.id];
        if (
          !order ||
          order.channelId !== message.channelId ||
          order.status === "closed"
        )
          return;
        assertCanClose(actor, order);
        markOrderClosing(order, message.author.id, reason);
        await saveOrders(store);
        try {
          await finishOrderClosure(
            message.client,
            store,
            order,
            await orderChannel(message.client, order),
          );
        } catch (error) {
          console.warn(`Order closure ${order.id} queued:`, errorCode(error));
          if (message.channel.isSendable())
            await message.channel
              .send(
                commandNotice(
                  "Order",
                  "Closure is queued. The bot will retry transcript generation; the ticket is retained for now.",
                ),
              )
              .catch(() => undefined);
        }
      });
    } catch (error) {
      if (message.channel.isSendable())
        await message.channel
          .send(
            commandNotice(
              "Order",
              error instanceof Error ? error.message : "Unable to close order.",
            ),
          )
          .catch(() => undefined);
    }
    return true;
  }
  const command = /^-(pr|completed)(?:\s+([\s\S]+))?$/i.exec(
    message.content.trim(),
  );
  const image = message.attachments.some(
    (a) =>
      a.contentType?.startsWith("image/") ||
      /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(a.name ?? ""),
  );
  if (!command && !image) return false;
  // Image processing remains serialized with other order writes.
  if (!command) {
    return serialOrder(async () => {
      const store = await readOrders();
      const reference = Object.values(store.orders).find(
        (o) =>
          o.threadId === message.channelId &&
          o.owner === message.author.id &&
          o.status === "onboarding" &&
          !o.closure,
      );
      if (!reference) return false;
      if (!reference.referenceReceived) {
        reference.referenceReceived = true;
        await saveOrders(store);
        const channel = await orderChannel(message.client, reference);
        await editOpening(channel, reference).catch(console.warn);
        await saveOrders(store);
        await advanceOnboarding(channel, store, reference);
      }
      return true;
    });
  }
  const action = command[1]?.toLowerCase() === "completed" ? "completed" : "pr";
  if (!message.channel.isSendable()) {
    console.warn(
      `Order command -${action}: cannot send in ${message.channelId}`,
    );
    return true;
  }
  const reply = (body: string) =>
    message.channel.isSendable()
      ? message.channel.send(commandNotice("Order", body))
      : Promise.reject(new Error("Order command channel unavailable."));
  const initial = await readOrders();
  const existing = Object.values(initial.orders).find(
    (o) => o.channelId === message.channelId && o.status !== "closed",
  );
  if (!existing) {
    const reference = Object.values(initial.orders).find(
      (o) => o.threadId === message.channelId && o.status !== "closed",
    );
    console.warn(
      `Order command -${action}: no active order for channel ${message.channelId}`,
    );
    await reply(
      reference?.channelId
        ? `Use this command in the main order channel <#${reference.channelId}>, not the References thread.`
        : "This command must be used in an active Services order ticket.",
    );
    return true;
  }
  if (existing.closure || existing.designer !== message.author.id) {
    console.warn(`Order command -${action}: rejected for order ${existing.id}`);
    await reply(
      existing.closure
        ? "This order is closing. Retry Close if needed."
        : "Only the assigned designer can use this command.",
    );
    return true;
  }
  const amount = (command[2] ?? "").trim();
  if (
    action === "pr" &&
    (!/^\d+$/.test(amount) ||
      Number(amount) < minimumPackagePrice ||
      Number(amount) > 100000000)
  ) {
    await reply(
      `Usage: -pr <whole Robux amount of at least ${minimumPackagePrice}>`,
    );
    return true;
  }
  if (runningOrderCommands.has(existing.id)) {
    await reply(
      "An order command is already being processed. Please do not request another payment.",
    );
    return true;
  }
  runningOrderCommands.add(existing.id);
  try {
    // Acknowledge before entering the serialized queue or waiting on external APIs.
    const progress = await reply(
      action === "pr"
        ? "Preparing your payment request… Please do not run the command again."
        : "Completing your order…",
    );
    try {
      await serialOrder(async () => {
        const store = await readOrders();
        const order = store.orders[existing.id];
        if (
          !order ||
          order.channelId !== message.channelId ||
          order.status === "closed" ||
          order.closure
        )
          throw new Error("This order is no longer available.");
        if (order.designer !== message.author.id)
          throw new Error("Only the assigned designer can use this command.");
        const channel = await orderChannel(message.client, order);
        console.log(`Order command -${action}: processing order ${order.id}`);
        if (action === "completed") {
          await completeOrder(message.client, store, order, channel);
        } else {
          const payment = await preparePayment(
            message.client,
            store,
            order,
            Number(amount),
          );
          await publishPaymentPanel(channel, store, order, payment);
          queueOrderRename(channel, order);
          await updateDesignerPanel(channel, order).catch(console.warn);
        }
        console.log(
          `Order command -${action}: completed for order ${order.id}`,
        );
      });
      await message.delete().catch(console.warn);
      await progress.delete().catch(() => undefined);
    } catch (error) {
      console.error(
        `Order command -${action} failed for ${existing.id}: ${errorCode(error)}`,
      );
      const body =
        error instanceof Error ? error.message : "Unable to process command.";
      await progress.edit({ ...commandNotice("Order", body), attachments: [] }).catch(async () => {
        await reply(body);
      });
    }
  } finally {
    runningOrderCommands.delete(existing.id);
  }
  return true;
}
export function needsClosedPaymentReview(
  order: ServiceOrder,
  payment: OrderPayment,
): boolean {
  return (
    !!order.closure &&
    payment.state === "paid" &&
    !!payment.transactionId &&
    !payment.closureReviewMessageId &&
    (!order.completedAt || order.paidPaymentId !== payment.id)
  );
}
export function startOrderMaintenance(client: Client): void {
  let busy = false;
  const nextSaleCheck = new Map<string, number>();
  const retiredCheckMs = 5 * 60 * 1000;
  const sweep = async () => {
    if (busy) return;
    busy = true;
    try {
      await serialOrder(async () => {
        const store = await loadOrders();
        for (const order of Object.values(store.orders)) {
          if (order.closure && order.status !== "closed") {
            try {
              const channel = await orderChannel(client, order).catch(
                (error) => {
                  if (
                    Number((error as { code?: number }).code) === 10003 &&
                    order.closure?.logMessageId &&
                    (order.closure.dmSent || order.closure.dmFailed)
                  )
                    return null;
                  throw error;
                },
              );
              if (channel)
                await finishOrderClosure(client, store, order, channel);
              else {
                order.status = "closed";
                for (const payment of order.payments)
                  payment.panelDisabled = true;
                await saveOrders(store);
              }
            } catch (error) {
              console.error(
                `Order closure retry ${order.id}:`,
                errorCode(error),
              );
            }
          }
          try {
            if (!order.closure && order.status !== "closed") {
              if (order.status === "ready" && !order.readyMessageId)
                await (async () =>
                  notifyReady(
                    await orderChannel(client, order),
                    store,
                    order,
                  ))().catch(console.error);
              if (
                order.status === "onboarding" &&
                order.confirmed &&
                order.referenceReceived
              )
                await (async () =>
                  advanceOnboarding(
                    await orderChannel(client, order),
                    store,
                    order,
                  ))().catch(console.error);
              if (
                order.designer &&
                !order.designerMessageId &&
                !["completed", "closed"].includes(order.status)
              ) {
                const channel = await orderChannel(client, order);
                const message = await channel.send(designerPayload(order));
                order.designerMessageId = message.id;
                await saveOrders(store);
                await message.pin().catch(console.warn);
              }
              if (order.paidPaymentId && !order.paymentConfirmedMessageId)
                await notifyPayment(client, store, order).catch(console.error);
            }
            if (
              (order.status === "completed" ||
                (order.status === "closed" && order.completedAt)) &&
              !order.logMessageId
            )
              await logOrder(client, store, order).catch(console.error);
            for (const payment of order.payments) {
              if (payment.state === "released") {
                nextSaleCheck.delete(payment.id);
                continue;
              }
              if (payment.state === "paid") {
                nextSaleCheck.delete(payment.id);
                if (needsClosedPaymentReview(order, payment)) {
                  try {
                    const log = await privateTranscriptChannel(client);
                    const marker = `Payment reference: ${payment.id}`;
                    const recent = await log.messages.fetch({ limit: 100 });
                    const old = recent.find(
                      (m) =>
                        m.author.id === client.user?.id &&
                        JSON.stringify(m.components).includes(marker),
                    );
                    payment.closureReviewMessageId = (
                      old ??
                      (await log.send(
                        notice(
                          "Closed Order Payment – Staff Review",
                          `Order **${order.id}** was closed with a verified payment of **${payment.charged} R$**. Customer: <@${order.owner}>. Review fulfillment or refund before paying out.\n-# ${marker}`,
                        ),
                      ))
                    ).id;
                    await saveOrders(store);
                  } catch (error) {
                    console.error(
                      `Closed order payment review ${order.id}:`,
                      errorCode(error),
                    );
                  }
                }
                if (!payment.closedAt || !payment.panelDisabled)
                  await stopPayment(client, store, order, payment);
                continue;
              }
              if (
                !order.closure &&
                order.status !== "closed" &&
                payment.state === "active" &&
                !payment.messageId &&
                !order.paidPaymentId &&
                Date.parse(payment.expiresAt) > Date.now()
              )
                await publishPaymentPanel(
                  await orderChannel(client, order),
                  store,
                  order,
                  payment,
                );
              if (
                Date.parse(payment.expiresAt) <= Date.now() ||
                payment.state === "retired"
              ) {
                await stopPayment(client, store, order, payment);
                payment.state = "retired";
                await saveOrders(store);
                if (Date.now() < (nextSaleCheck.get(payment.id) ?? 0)) continue;
                nextSaleCheck.set(payment.id, Date.now() + retiredCheckMs);
                const sale = await checkPayment(store, payment);
                if (sale)
                  await recordPayment(client, store, order, payment, sale);
                else if (
                  payment.closedAt &&
                  payment.panelDisabled &&
                  Date.now() - Date.parse(payment.closedAt) >= grace
                ) {
                  payment.state = "released";
                  await saveOrders(store);
                }
              }
            }
          } catch (error) {
            console.error(
              `Order maintenance ${order.id}:`,
              error instanceof Error ? error.message : error,
            );
          }
        }
      });
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void sweep().catch(console.error), 60000);
  timer.unref();
  void sweep().catch(console.error);
}
