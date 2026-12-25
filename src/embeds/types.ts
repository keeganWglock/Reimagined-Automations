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

export type EmbedStore = {
  embeds: Record<string, SavedEmbed>;
};

export function emptyEmbed(): EmbedBody {
  return {
    timestamp: false,
    fields: [],
  };
}
