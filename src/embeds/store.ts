/**
 * Purpose: Reads and writes saved embeds in data/embeds.json.
 * Edit: Use updateEmbedStore for writes; account for existing stored data.
 * Stability: High: persistent editor content.
 * Data: data/embeds.json.
 * Debug: Check JSON validity and saved IDs before editing records.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { projectPath } from "../core/state.js";
import type { EmbedStore, SavedEmbed } from "./types.js";

const storePath = projectPath("data", "embeds.json");

let writeQueue = Promise.resolve();

/** Read saved embeds from disk, returning an empty store on first run. */
export async function loadEmbedStore(): Promise<EmbedStore> {
  try {
    const raw = await readFile(storePath, "utf8");
    const parsed = JSON.parse(raw) as EmbedStore;
    return { embeds: parsed.embeds ?? {} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { embeds: {} };
    }
    throw error;
  }
}

/** Insert or update one saved embed and refresh its timestamp. */
export async function saveEmbed(record: SavedEmbed): Promise<SavedEmbed> {
  const next = { ...record, updatedAt: new Date().toISOString() };
  await updateEmbedStore((store) => ({
    embeds: {
      ...store.embeds,
      [next.id]: next,
    },
  }));
  return next;
}

/** Remove a saved embed by ID. */
export async function deleteEmbed(id: string): Promise<SavedEmbed | undefined> {
  let removed: SavedEmbed | undefined;
  await updateEmbedStore((store) => {
    removed = store.embeds[id];
    const embeds = { ...store.embeds };
    delete embeds[id];
    return { embeds };
  });
  return removed;
}

/** Look up one saved embed by ID. */
export async function getEmbed(id: string): Promise<SavedEmbed | undefined> {
  const store = await loadEmbedStore();
  return store.embeds[id];
}

/** Return saved embeds ordered by most recent edit. */
export async function listEmbeds(): Promise<SavedEmbed[]> {
  const store = await loadEmbedStore();
  return Object.values(store.embeds).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Look up a saved embed by case-insensitive name or ID. */
export async function findEmbedByName(name: string): Promise<SavedEmbed | undefined> {
  const needle = name.trim().toLowerCase();
  const embeds = await listEmbeds();
  return embeds.find((embed) => embed.name.toLowerCase() === needle || embed.id === needle);
}

/** Serialize read-modify-write operations on the saved embed file. */
async function updateEmbedStore(updater: (store: EmbedStore) => EmbedStore): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    const current = await loadEmbedStore();
    const next = updater(current);
    await mkdir(path.dirname(storePath), { recursive: true });
    await writeFile(storePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  });
  await writeQueue;
}
