import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.join(rootDir, "data");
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

let writeQueue = Promise.resolve();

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

export async function saveState(state: BotState): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  });
  await writeQueue;
}

export async function updateState(
  updater: (state: BotState) => BotState | Promise<BotState>,
): Promise<BotState> {
  let nextState: BotState = {};
  writeQueue = writeQueue.then(async () => {
    const current = await loadState();
    nextState = await updater(current);
    await mkdir(dataDir, { recursive: true });
    await writeFile(statePath, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
  });
  await writeQueue;
  return nextState;
}

export function projectPath(...parts: string[]): string {
  return path.join(rootDir, ...parts);
}
