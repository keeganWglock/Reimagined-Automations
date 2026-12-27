/**
 * Purpose: Reads and serializes panel and verification state in data/state.json.
 * Edit: Extend BotState and use updateState for concurrent writes.
 * Stability: High: persistent state; migration and write behavior need care.
 * Data: data/state.json.
 * Debug: Check JSON validity and saved message IDs before replacing state.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// This module lives in src/core. Resolve from the file so PM2 can use any cwd.
const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
// Keep runtime records outside the Git checkout when a migrated directory is configured.
// Never create a new empty external directory on a typo or missing mount.
const configuredDataDir = process.env.REIMAGINED_DATA_DIR?.trim();
export const hasExternalDataDirectory = !!configuredDataDir;
if (configuredDataDir && !path.isAbsolute(configuredDataDir)) {
  throw new Error("REIMAGINED_DATA_DIR must be an absolute path.");
}
const dataDir = configuredDataDir
  ? path.resolve(configuredDataDir)
  : path.join(rootDir, "data");
if (
  configuredDataDir &&
  !statSync(dataDir, { throwIfNoEntry: false })?.isDirectory()
) {
  throw new Error(
    "Configured runtime data directory does not exist. Restore it before starting the bot.",
  );
}
const statePath = path.join(dataDir, "state.json");

export type PendingVerification = {
  sessionId: string;
  expiresAt: string;
};

export type BotState = {
  guildId?: string;
  dashboardMessageId?: string;
  verificationMessageId?: string;
  affiliatesMessageId?: string;
  emojis?: Record<string, { id: string; name: string }>;
  pendingVerifications?: Record<string, PendingVerification>;
};

// All panel and verification state writes share one queue to avoid lost updates.
let writeQueue = Promise.resolve();

/** Read persisted panel and verification state, using an empty state on first run. */
export async function loadState(): Promise<BotState> {
  try {
    const raw = await readFile(statePath, "utf8");
    return JSON.parse(raw) as BotState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

/** Queue a complete state write so simultaneous saves do not overlap. */
export async function saveState(state: BotState): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  });
  await writeQueue;
}

/** Read, change, and write state within one serialized update. */
export async function updateState(
  updater: (state: BotState) => BotState | Promise<BotState>,
): Promise<BotState> {
  let nextState: BotState = {};
  writeQueue = writeQueue.then(async () => {
    const current = await loadState();
    nextState = await updater(current);
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      statePath,
      `${JSON.stringify(nextState, null, 2)}\n`,
      "utf8",
    );
  });
  await writeQueue;
  return nextState;
}

/** Resolve an asset or data path from the project root, independent of working directory. */
export function projectPath(...parts: string[]): string {
  if (!parts.length) return rootDir;
  const relative = path.join(...parts);
  // Handle both projectPath("data", "file") and older saved "data/package-files/..." paths.
  if (relative === "data") return dataDir;
  if (relative.startsWith(`data${path.sep}`)) {
    return path.join(dataDir, relative.slice(5));
  }
  return path.join(rootDir, ...parts);
}
