/** Management can assist in private support and service tickets without claiming them. */
import {
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  type OverwriteData,
  type PermissionOverwriteOptions,
  type TextChannel,
} from "discord.js";
import { config } from "./config.js";

export const ticketManagementRoles: readonly string[] = [
  config.roles.manager,
  config.roles.supervisor,
];

const managementAccess = {
  ViewChannel: true,
  ReadMessageHistory: true,
  SendMessages: true,
  SendMessagesInThreads: true,
  AttachFiles: true,
  EmbedLinks: true,
} satisfies PermissionOverwriteOptions;
const accessBits = new PermissionsBitField(
  Object.keys(managementAccess).map(
    (name) => PermissionFlagsBits[name as keyof typeof managementAccess],
  ),
);

/** Only grant ticket access; no claim, payment or management command permissions. */
export function managementTicketOverwrites(): OverwriteData[] {
  return ticketManagementRoles.map((id) => ({
    id,
    type: OverwriteType.Role,
    allow: accessBits.bitfield,
  }));
}

/** Repair existing open ticket overwrites, preserving all unrelated permissions. */
export async function syncTicketManagementAccess(
  channel: TextChannel,
): Promise<void> {
  if (channel.guildId !== config.guildId)
    throw new Error(
      "Cannot grant management access outside the configured guild.",
    );
  for (const id of ticketManagementRoles) {
    const existing = channel.permissionOverwrites.cache.get(id);
    if (
      existing?.type === OverwriteType.Role &&
      existing.allow.has(accessBits.bitfield, false) &&
      !existing.deny.any(accessBits.bitfield, false)
    )
      continue;
    await channel.permissionOverwrites.edit(id, managementAccess, {
      type: OverwriteType.Role,
      reason: "Allow managers and supervisors to assist in tickets",
    });
  }
}

/** Preserve the existing order-closure freeze before transcript generation. */
export async function freezeTicketManagementAccess(
  channel: TextChannel,
): Promise<void> {
  for (const id of ticketManagementRoles) {
    await channel.permissionOverwrites.edit(
      id,
      { SendMessages: false, SendMessagesInThreads: false },
      {
        type: OverwriteType.Role,
        reason: "Order closing; preserve transcript history",
      },
    );
  }
}
