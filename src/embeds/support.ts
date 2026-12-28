/**
 * Purpose: Defines support ticket component IDs and message layouts.
 * Edit: Change ticket copy and buttons here; update features/support.ts if IDs change.
 * Stability: Medium: button IDs are coupled to ticket routing.
 * Data: Support message layouts; ticket records live in data/supportTickets.json.
 * Debug: Check component IDs and transcript URL before sending a closure layout.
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
  TextDisplayBuilder,
  escapeMarkdown,
} from "discord.js";
import { appendFooter, artwork, artworkFile, footerFile } from "../core/branding.js";
import { config } from "../core/config.js";
import { projectPath } from "../core/state.js";

// Ticket channel, role, log, and banner settings used by the support workflow.
export const supportConfig = {
  category: "1585457441808720014",
  staffRole: "1585424980861124648",
  logChannel: "1585455695845925007",
  banner: "assets/banners/RD_Assistance.webp",
} as const;

// Button IDs are persisted in posted messages; change these with the route checks.
export const supportIds = {
  inquiry: "rd:support:inquiry",
  claim: "rd:support:claim",
  unclaim: "rd:support:unclaim",
  close: "rd:support:close",
  reason: "rd:support:reason",
  confirm: "rd:support:confirm",
} as const;

const text = (content: string) => new TextDisplayBuilder().setContent(content);
const separator = (large = false) =>
  new SeparatorBuilder()
    .setDivider(true)
    .setSpacing(large ? SeparatorSpacingSize.Large : SeparatorSpacingSize.Small);
const bannerName = "RD_Assistance.webp";
const banner = () =>
  new MediaGalleryBuilder().addItems(
    new MediaGalleryItemBuilder().setURL(`attachment://${bannerName}`),
  );
const bannerFile = () =>
  new AttachmentBuilder(projectPath(supportConfig.banner), { name: bannerName });
const closeButton = (id: string) =>
  new ButtonBuilder().setCustomId(id).setLabel("Close").setStyle(ButtonStyle.Secondary);

// Escape user-written markdown and prevent injected mention syntax.
/** Escape ticket text before inserting it into a Discord display. */
function safeText(value: string): string {
  return escapeMarkdown(value).replaceAll("@", "@\u200b");
}

/** Build the first message and controls for a new support ticket. */
export function openingPayload(ticket: {
  id: string;
  owner: string;
  inquiry?: string;
  claimedBy?: string;
}) {
  const user = `<@${ticket.owner}>`;
  const inquiry = safeText(ticket.inquiry || "No inquiry provided.");
  const claim = new ButtonBuilder()
    .setCustomId(ticket.claimedBy ? supportIds.unclaim : supportIds.claim)
    .setLabel(ticket.claimedBy ? "Unclaim" : "Claim")
    .setStyle(ButtonStyle.Secondary);
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addMediaGalleryComponents(banner())
    .addSeparatorComponents(separator(true))
    .addTextDisplayComponents(
      text(
        `# Assistance\nThank you ${user} for opening up a support ticket. Please send all details and information required for our customer relations team to assist you as quickly as possible. Refrain from pinging within 24 hours of opening. Not responding within 18 hours is grounds for a instant closure.\n\n**Inquiry:**\n“${inquiry}”`,
      ),
    );
  if (ticket.claimedBy)
    container.addTextDisplayComponents(text(`-# Claimed by <@${ticket.claimedBy}>`));
  container
    .addSeparatorComponents(separator())
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(claim, closeButton(supportIds.close)),
    );
  appendFooter(container);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [text(`${user} <@&${supportConfig.staffRole}>`), container],
    files: [bannerFile(), footerFile()],
    allowedMentions: { users: [ticket.owner], roles: [supportConfig.staffRole] },
  };
}

/** Build a short notice inside a support channel. */
export function supportNotice(body: string) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [appendFooter(new ContainerBuilder().clearAccentColor().addTextDisplayComponents(text(body)))],
    files: [footerFile()],
    allowedMentions: { parse: [] as never[] },
  };
}

/** Build the confirmation prompt sent before a ticket closes. */
export function closeRequestPayload(owner: string) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [
      appendFooter(new ContainerBuilder()
        .clearAccentColor()
        .addTextDisplayComponents(
          text("## Close Request"),
          text(
            `<@${owner}>, has your inquiry been resolved? If you no longer need assistance, please click **Close** below. If you still need help, let our Customer Relations team know before closing the ticket.`,
          ),
        )
        .addSeparatorComponents(separator())
        .addActionRowComponents(
          new ActionRowBuilder<ButtonBuilder>().addComponents(closeButton(supportIds.confirm)),
        )),
    ],
    files: [footerFile()],
    allowedMentions: { users: [owner] },
  };
}

/** Build the closure message or log entry from ticket details. */
export function closedPayload(
  ticket: {
    id: string;
    owner: string;
    closer?: string;
    reason?: string;
    closedAt?: number;
    transcript?: string;
  },
  log: boolean,
) {
  const container = new ContainerBuilder()
    .clearAccentColor()
    .addMediaGalleryComponents(artwork(config.assets.transcriptBanner))
    .addSeparatorComponents(separator(true))
    .addTextDisplayComponents(
      text("## Ticket Closed"),
      text(
        log
          ? "A support ticket has been closed."
          : "Thank you for contacting us. We hope you had a great support experience! If you still require assistance, feel free to open another ticket.",
      ),
      text(
        `- **Support ID:** ${ticket.id}\n${log ? `- **Member:** <@${ticket.owner}>\n` : ""}- **Closed by:** <@${ticket.closer}>\n- **Reason:** ${safeText(ticket.reason || "Not provided")}\n- **Closed at:** <t:${Math.floor(ticket.closedAt! / 1000)}:F>`,
      ),
    )
    .addSeparatorComponents(separator())
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel("Transcript")
          .setURL(ticket.transcript!),
      ),
    );
  appendFooter(container);
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [container],
    files: [artworkFile(config.assets.transcriptBanner), footerFile()],
    allowedMentions: { parse: [] as never[] },
  };
}
