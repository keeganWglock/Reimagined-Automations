/**
 * Purpose: Defines saved embed, button, select, and reply data shapes.
 * Edit: Update types alongside store migration and rendering.
 * Stability: High: schema affects persisted embeds.
 * Data: Types for data/embeds.json.
 * Debug: Update runtime store migration and render rules when changing a field.
 */
// Serialized component emoji; custom emojis have an ID, Unicode emojis do not.
export type StoredEmoji = {
  id?: string;
  name: string;
  animated?: boolean;
};

export type EmbedField = {
  name: string;
  value: string;
  inline: boolean;
};

// Editable Discord embed content persisted in data/embeds.json.
export type EmbedBody = {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  authorName?: string;
  authorIconUrl?: string;
  authorUrl?: string;
  footerText?: string;
  footerIconUrl?: string;
  thumbnailUrl?: string;
  imageUrl?: string;
  timestamp: boolean;
  fields: EmbedField[];
};

export type EmbedReply = {
  content?: string;
  ephemeral: boolean;
  embed?: EmbedBody;
};

export type EmbedButton = {
  id: string;
  label: string;
  style: "primary" | "secondary" | "success" | "danger" | "link";
  emoji?: StoredEmoji;
  url?: string;
  reply?: EmbedReply;
};

export type EmbedSelectOption = {
  label: string;
  value: string;
  description?: string;
  emoji?: StoredEmoji;
  reply: EmbedReply;
};

export type EmbedSelect = {
  id: string;
  placeholder: string;
  options: EmbedSelectOption[];
};

// One saved editor record, including its posted message and component settings.
export type SavedEmbed = {
  id: string;
  name: string;
  createdBy: string;
  updatedAt: string;
  content?: string;
  embed: EmbedBody;
  buttons: EmbedButton[];
  selects: EmbedSelect[];
  channelId?: string;
  messageId?: string;
};

// Top-level persistent file shape; change this with a store migration.
export type EmbedStore = {
  embeds: Record<string, SavedEmbed>;
};

/** Create the blank data model used when an editor session starts. */
export function emptyEmbed(): EmbedBody {
  return {
    timestamp: false,
    fields: [],
  };
}
