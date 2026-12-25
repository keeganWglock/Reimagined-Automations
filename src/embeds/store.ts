import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { projectPath } from "../state.js";
import type { EmbedStore, SavedEmbed } from "./types.js";

const storePath = projectPath("data", "embeds.json");

let writeQueue = Promise.resolve();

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

export async function getEmbed(id: string): Promise<SavedEmbed | undefined> {
  const store = await loadEmbedStore();
  return store.embeds[id];
}

export async function listEmbeds(): Promise<SavedEmbed[]> {
  const store = await loadEmbedStore();
  return Object.values(store.embeds).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function findEmbedByName(name: string): Promise<SavedEmbed | undefined> {
  const needle = name.trim().toLowerCase();
  const embeds = await listEmbeds();
  return embeds.find((embed) => embed.name.toLowerCase() === needle || embed.id === needle);
}

async function updateEmbedStore(updater: (store: EmbedStore) => EmbedStore): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    const current = await loadEmbedStore();
    const next = updater(current);
    await mkdir(path.dirname(storePath), { recursive: true });
    await writeFile(storePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  });
  await writeQueue;
}
