/**
 * Purpose: Components V2 layouts for service panels, onboarding, payments, and transcripts.
 * Edit: Change copy here; do not change component IDs independently of commerce/orders.ts.
 */
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  escapeMarkdown,
} from "discord.js";
import { projectPath } from "../core/state.js";
import { appendFooter, footerFile } from "../core/branding.js";
import { config } from "../core/config.js";
import {
  serviceConfig,
  serviceNames,
  statusNames,
  type ServiceStatus,
  type ServiceName,
} from "../core/serviceConfig.js";
import type {
  ServiceOrder,
  OrderPayment,
  OrderStore,
} from "../commerce/orderStore.js";
export type StatusIcons = Partial<Record<ServiceStatus, string>>;
const fallback: Record<ServiceStatus, string> = {
  opened: "🟢 **OPENED**",
  delayed: "🟡 **DELAYED**",
  closed: "🔴 **CLOSED**",
  reimagined: "🔵 **REIMAGINED+**",
};
const description: Record<ServiceStatus, string> = {
  opened: "Orders are open to everyone.",
  delayed: "Orders are open, but turnaround may take longer.",
  closed: "New orders are not being accepted.",
  reimagined: "Orders are available to Reimagined+ members only.",
};
const text = (s: string) => new TextDisplayBuilder().setContent(s);
const sep = () =>
  new SeparatorBuilder()
    .setDivider(true)
    .setSpacing(SeparatorSpacingSize.Small);
const container = () => new ContainerBuilder().clearAccentColor();
const safe = (s: string) => escapeMarkdown(s).replaceAll("@", "@\u200b");
const none = { parse: [] as never[] };
const button = (id: string, name: string, disabled = false) =>
  new ButtonBuilder()
    .setCustomId(id)
    .setLabel(name)
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(disabled);
const link = (url: string, name: string) =>
  new ButtonBuilder().setURL(url).setLabel(name).setStyle(ButtonStyle.Link);
const row = (...buttons: ButtonBuilder[]) =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
const banner = (file: string) =>
  new MediaGalleryBuilder().addItems(
    new MediaGalleryItemBuilder().setURL(
      `attachment://${file.split("/").pop()}`,
    ),
  );
const file = (p: string) =>
  new AttachmentBuilder(projectPath(p), { name: p.split("/").pop()! });
const badge = (status: ServiceStatus, icons: StatusIcons) =>
  icons[status] || fallback[status];
const statusLines = (statuses: OrderStore["statuses"], icons: StatusIcons) =>
  serviceNames
    .map((name) => `**${name}** • ${badge(statuses[name], icons)}`)
    .join("\n");
export function servicesPayload() {
  const panel = container()
    .addMediaGalleryComponents(banner(serviceConfig.servicesBanner))
    .addSeparatorComponents(sep())
    .addTextDisplayComponents(
      text(
        "## Services\nFrom custom liveries and uniforms to graphics and development, our team is ready to bring your ideas to life. By placing an order, you agree to our Terms of Service.",
      ),
    )
    .addActionRowComponents(
      row(
        button("rd:order:status", "Order Status").setStyle(ButtonStyle.Primary),
        button("rd:order:agreement", "Order Agreement"),
        button("rd:order:pricing", "Pricing"),
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId("rd:order:select")
          .setPlaceholder("Select an order type")
          .addOptions(
            serviceNames.map((name) => ({ label: name, value: name })),
          ),
      ),
    );
  appendFooter(panel);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [panel],
    files: [file(serviceConfig.servicesBanner), footerFile()],
    allowedMentions: none,
  };
}
export function statusPayload(
  statuses: OrderStore["statuses"],
  icons: StatusIcons,
) {
  const panel = container()
    .addMediaGalleryComponents(banner(serviceConfig.statusBanner))
    .addSeparatorComponents(sep().setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(
      text(
        "## Order Statuses\nCheck availability before opening an order. Please allow our team time to update the statuses as needed.",
      ),
      text(
        statusNames
          .map((s) => `${badge(s, icons)} • ${description[s]}`)
          .join("\n"),
      ),
      text(`## Current Statuses\n${statusLines(statuses, icons)}`),
    );
  appendFooter(panel);
  return {
    flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral] as const,
    components: [panel],
    files: [file(serviceConfig.statusBanner), footerFile()],
    allowedMentions: none,
  };
}
export function notice(title: string, body: string, withFooter = true) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [
      withFooter ? appendFooter(container().addTextDisplayComponents(text(`## ${title}\n${body}`))) : container().addTextDisplayComponents(text(`## ${title}\n${body}`)),
    ],
    files: withFooter ? [footerFile()] : [],
    allowedMentions: none,
  };
}
export function openingPayload(order: ServiceOrder) {
  const first = container()
    .addMediaGalleryComponents(banner(serviceConfig.servicesBanner))
    .addSeparatorComponents(sep())
    .addTextDisplayComponents(
      text(
        `## New Order\n<@${order.owner}> has opened a new ${order.service.toLowerCase()} order. Review your onboarding details, confirm them and upload your references in the thread below.`,
      ),
    )
    .addSeparatorComponents(sep())
    .addTextDisplayComponents(
      text(
        "By opening an order, you agree to our Terms of Service. If anything needs changing, edit your onboarding before confirming. Chat will open once onboarding and references are complete.",
      ),
    );
  const locked = order.status !== "onboarding" || !!order.closure;
  const second = container()
    .addTextDisplayComponents(
      text(
        `## Order Onboarding\n**Product(s):** ${safe(order.products)}\n**Quantity:** ${order.quantity}\n**Budget:** R$${order.budget.toLocaleString("en-US")}\n**Description:** ${safe(order.description)}\n\nConfirm your details and upload at least one image in References. We'll notify our designers once both are complete.`,
      ),
    )
    .addTextDisplayComponents(
      text(
        `-# Onboarding: ${order.confirmed ? "Confirmed" : "Awaiting confirmation"} • References: ${order.referenceReceived ? "Received" : "Awaiting images"}`,
      ),
    )
    .addActionRowComponents(
      row(
        button(
          `rd:order:confirm:${order.id}`,
          "Confirm Onboarding",
          locked || order.confirmed,
        ),
        button(`rd:order:edit:${order.id}`, "Edit Onboarding", locked),
        link(
          `https://discord.com/channels/${config.guildId}/${order.threadId}`,
          "References",
        ),
        button(
          `rd:order:close:${order.id}`,
          "Close",
          order.status === "closed",
        ),
      ),
    );
  appendFooter(second);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [first, second],
    files: [file(serviceConfig.servicesBanner), footerFile()],
    allowedMentions: none,
  };
}
export function readyPayload(order: ServiceOrder, role: string) {
  const panel = container()
    .addTextDisplayComponents(
      text(
        "## Onboarding Completed\nYour details and references are ready. Our designers have been notified and will claim your order when available. Please stay active and keep any additional instructions in this ticket.",
      ),
    )
    .addActionRowComponents(
      row(
        button(
          `rd:order:claim:${order.id}`,
          "Claim",
          !!order.designer || order.status !== "ready" || !!order.closure,
        ),
        button(
          `rd:order:close:${order.id}`,
          "Close",
          order.status === "closed",
        ),
      ),
    );
  appendFooter(panel);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [text(`<@&${role}>`), panel],
    files: [footerFile()],
    allowedMentions: { roles: [role], users: [] as string[] },
  };
}
export function designerPayload(order: ServiceOrder) {
  const done =
    order.status === "completed" ||
    order.status === "closed" ||
    !!order.closure;
  const panel = container()
    .addTextDisplayComponents(
      text(
        `## Order Claimed\nYour order has been claimed by <@${order.designer}>. Your designer will keep you updated as work progresses. The controls below are reserved for the designer assigned to this order.\n\n-# Current status: ${order.status}`,
      ),
    )
    .addActionRowComponents(
      row(
        button(`rd:order:state:${order.id}:started`, "Started", done),
        button(`rd:order:state:${order.id}:hold`, "On Hold", done),
        button(`rd:order:state:${order.id}:payment`, "Payment Required", done),
        button(`rd:order:state:${order.id}:completed`, "Completed", done),
        button(
          `rd:order:close:${order.id}`,
          "Close",
          order.status === "closed",
        ),
      ),
    );
  appendFooter(panel);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [panel],
    files: [footerFile()],
    allowedMentions: none,
  };
}
export function paymentPayload(order: ServiceOrder, payment: OrderPayment) {
  const active =
    !order.closure &&
    order.status !== "closed" &&
    payment.state === "active" &&
    !payment.closedAt &&
    Date.parse(payment.expiresAt) > Date.now() &&
    !order.paidPaymentId;
  const panel = container()
    .addTextDisplayComponents(
      text(
        `## Payment Required\nPayment is required for your order. Purchase the item below, then select **I've Paid**. This payment expires <t:${Math.floor(Date.parse(payment.expiresAt) / 1000)}:R>. If you already own the item, request a different one before paying.\n\n-# Charged price: **${payment.charged.toLocaleString("en-US")} R$** (includes Roblox tax fees)`,
      ),
    )
    .addActionRowComponents(
      row(
        link(payment.url, "Purchase").setDisabled(!active),
        button(
          `rd:order:paid:${order.id}:${payment.id}`,
          "I've Paid",
          !!order.closure ||
            order.status === "closed" ||
            !!order.paidPaymentId ||
            payment.state === "released",
        ),
        button(
          `rd:order:swap:${order.id}:${payment.id}`,
          "Already Owned? Swap Item",
          !active,
        ),
      ),
    );
  appendFooter(panel);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [panel],
    files: [footerFile()],
    allowedMentions: none,
  };
}
export function paymentConfirmedPayload(order: ServiceOrder) {
  return {
    ...notice(
      "Payment Confirmed",
      `<@${order.owner}>, your payment has been verified. <@${order.designer}> has been notified and will continue with your order.`,
    ),
    allowedMentions: { users: [order.owner, order.designer!] },
  };
}
export function completedPayload(order: ServiceOrder) {
  const panel = container()
    .addTextDisplayComponents(
      text(
        "## Order Completed\nYour order is complete and ready for you. Please save your delivered files before the ticket is closed. If something needs attention, let your designer know.",
      ),
    )
    .addActionRowComponents(
      row(
        button(
          `rd:order:log:${order.id}`,
          "Log Order – Designer Only",
          !!order.logMessageId || !!order.closure,
        ),
        button(`rd:review:order:${order.id}`, "Leave a Review"),
        button(
          `rd:order:close:${order.id}`,
          "Close",
          order.status === "closed",
        ),
      ),
    );
  appendFooter(panel);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [panel],
    files: [footerFile()],
    allowedMentions: none,
  };
}
export function orderLogPayload(
  order: ServiceOrder,
  payment: OrderPayment,
  designerName: string,
  buyerName: string,
) {
  const net = Math.floor((payment.charged * 70) / 100);
  const payout = Math.round((net * 90) / 100);
  const panel = container()
    .addTextDisplayComponents(text("## Order Log"))
    .addSeparatorComponents(sep())
    .addTextDisplayComponents(
      text(
        `**Designer:** ${safe(designerName)} (\`${order.designer}\`)\n**Customer:** ${safe(buyerName)} (\`${order.owner}\`)\n**Order ID:** ${order.id}\n**Order Type:** ${order.service}\n**Products:** ${safe(order.products)}\n**Order Price:** ${payment.price} R$\n**Credits Applied:** 0 R$\n**Total Robux Paid:** ${payment.charged} R$\n**Total USD Paid:** $0.00\n**Net Received:** ${net} R$\n**Designer Earnings (90%):** ${payout} R$`,
      ),
      text(`-# Logged at <t:${Math.floor(Date.now() / 1000)}:F>`),
    );
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [panel],
    allowedMentions: none,
  };
}
export function orderTranscriptPayload(order: ServiceOrder, staffLog = false) {
  const closure = order.closure;
  if (!closure?.transcript) throw new Error("Order transcript is missing.");
  const panel = container()
    .addMediaGalleryComponents(banner(serviceConfig.transcriptBanner))
    .addSeparatorComponents(sep().setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(
      text("## Order Closed"),
      text(
        "Your order ticket has been closed. If something was wrong, or you want to place another order, you may open a new ticket.",
      ),
      text(
        `**Order #:** ${order.id}${staffLog ? `\n**Customer:** <@${order.owner}>\n**Service:** ${order.service}${order.designer ? `\n**Designer:** <@${order.designer}>` : ""}` : ""}`,
      ),
      text(
        `## Order Details\n- **Order Status:** ${order.status[0]!.toUpperCase()}${order.status.slice(1)}\n- **Onboarding Confirmed:** ${order.confirmed ? "Yes" : "No"}\n\n## Onboarding Information\n- **Budget:** ${order.budget.toLocaleString("en-US")} R$\n- **Quantity:** ${order.quantity}\n- **Products:** ${safe(order.products)}`,
      ),
      text(
        `- **Closed by:** <@${closure.closer}>\n- **Reason:** ${safe(closure.reason)}${staffLog ? `\n- **Closed at:** <t:${Math.floor(closure.closedAt / 1000)}:F>` : ""}`,
      ),
    )
    .addSeparatorComponents(sep())
    .addActionRowComponents(
      row(
        link(closure.transcript, "Transcript"),
        ...(staffLog && closure.referencesTranscript
          ? [link(closure.referencesTranscript, "References Transcript")]
          : []),
      ),
    );
  if (!staffLog && order.completedAt && order.designer) panel.addActionRowComponents(row(button(`rd:review:order:${order.id}`, "Leave a Review")));
  appendFooter(panel);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [panel],
    files: [file(serviceConfig.transcriptBanner), footerFile()],
    allowedMentions: none,
  };
}
export function isService(value: string): value is ServiceName {
  return (serviceNames as readonly string[]).includes(value);
}
