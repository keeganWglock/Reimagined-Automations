/**
 * Purpose: Wraps Dock verification API requests, errors, and rate limiting.
 * Edit: Update endpoint payloads and retry behavior here when Dock changes.
 * Stability: High: external authentication dependency.
 * Data: Dock API state is external; key and PID in .env.
 * Debug: Check HTTP status, Dock error code, and request quota without logging the key.
 */
import { debugEvent, errorCode } from "../core/debug.js";
const apiBase = "https://api.docksys.xyz/v2";
const minRequestGapMs = 1000;

export type DockTier = "free" | "premium";

type DockErrorBody = {
  status: number;
  error?: {
    code?: string;
    message?: string;
  };
  meta?: {
    rateLimit?: {
      retryAfter?: number | null;
    };
    tier?: DockTier;
  };
};

type DockSuccess<T> = {
  status: number;
  data: T;
  meta?: {
    tier?: DockTier;
    rateLimit?: {
      remaining?: number | null;
      retryAfter?: number | null;
    };
  };
};

export type DockKeyInfo = {
  pid: string | null;
  status: string;
  tier: DockTier;
  quota: {
    requestsRemaining: number | null;
    requestsLimit: number | null;
    unlimited: boolean;
    resetsAt: string | null;
  };
};

export type DockVerificationStatus = {
  linked: boolean;
  discordId: string;
  robloxId: string | null;
  lastVerifiedAt: string | null;
};

export type DockSession = {
  id: string;
  pid: string;
  clientId: string;
  guildId: string | null;
  status: "pending" | "completed" | "expired" | "cancelled";
  statusReason: string | null;
  expiresAt: string;
  verifyUrl: string;
  reusedExisting?: boolean;
  result: {
    discordId: string | null;
    robloxId: string | null;
    verifiedAt: string | null;
  } | null;
};

/** Preserve HTTP status and Dock error codes so verification can show useful failures. */
export class DockApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

let nextRequestAt = 0;

/** Fetch Dock key capabilities during startup checks. */
export async function getDockKeyInfo(): Promise<DockKeyInfo> {
  return dockRequest<DockKeyInfo>("/key");
}

/** Look up the Roblox account linked to a Discord user. */
export async function getDiscordVerification(
  discordId: string,
  guildId: string,
): Promise<DockVerificationStatus> {
  const params = new URLSearchParams({
    discordId,
    guildId,
  });
  return dockRequest<DockVerificationStatus>(`/verifications/discord?${params}`);
}

/** Create a Dock verification session for a Discord user. */
export async function createVerificationSession(options: {
  pid: string;
  clientId: string;
  guildId: string;
  idempotencyKey: string;
}): Promise<DockSession> {
  return dockRequest<DockSession>("/sessions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": options.idempotencyKey,
    },
    body: JSON.stringify({
      pid: options.pid,
      clientId: options.clientId,
      guildId: options.guildId,
    }),
  });
}

/** Poll Dock for the latest status of a verification session. */
export async function getVerificationSession(
  sessionId: string,
  waitSeconds = 25,
): Promise<DockSession> {
  const wait = Math.min(25, Math.max(0, waitSeconds));
  return dockRequest<DockSession>(`/sessions/${sessionId}?wait=${wait}`);
}

/** Send an authenticated Dock request with rate-limit and in-progress retries. */
async function dockRequest<T>(path: string, init: RequestInit = {}, attempt = 0): Promise<T> {
  const apiKey = process.env.DOCK_API_KEY;
  if (!apiKey) {
    throw new DockApiError("Missing DOCK_API_KEY.", 500, "MISSING_API_KEY");
  }

  await waitForFreePlanSlot();

  const phase = path.startsWith("/sessions/")
    ? "session_poll"
    : path.startsWith("/sessions")
      ? "session_create"
      : path.startsWith("/verifications/")
        ? "link_lookup"
        : "key_check";
  const started = Date.now();

  let response: Response;
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    debugEvent("dock", "request_failed", {
      phase,
      count: attempt,
      errorCode: errorCode(error),
      durationMs: Date.now() - started,
    });
    throw error;
  }
  debugEvent("dock", "response", {
    phase,
    httpStatus: response.status,
    count: attempt,
    durationMs: Date.now() - started,
  });

  if (response.status === 304) {
    throw new DockApiError("Dock returned an unexpected cached response.", 304, "NOT_MODIFIED");
  }

  const payload = (await response.json()) as DockSuccess<T> | DockErrorBody;
  const retryAfter = Number(
    response.headers.get("Retry-After") ?? payload.meta?.rateLimit?.retryAfter ?? 1,
  );

  // Rate-limit retries use the server's delay; keep the cap to avoid endless waits.
  if (response.status === 429 && attempt < 4) {
    debugEvent("dock", "retry_scheduled", {
      phase,
      httpStatus: response.status,
      count: attempt + 1,
    });
    await sleep(Math.max(1, retryAfter) * 1000);
    return dockRequest<T>(path, init, attempt + 1);
  }

  if (
    response.status === 503 &&
    payload &&
    "error" in payload &&
    payload.error?.code === "IDEMPOTENCY_IN_PROGRESS" &&
    attempt < 4
  ) {
    debugEvent("dock", "retry_scheduled", {
      phase,
      httpStatus: response.status,
      count: attempt + 1,
    });
    await sleep(2000);
    return dockRequest<T>(path, init, attempt + 1);
  }

  if (!response.ok || !("data" in payload)) {
    const error = "error" in payload ? payload.error : undefined;
    throw new DockApiError(
      error?.message ?? `Dock request failed with HTTP ${response.status}.`,
      response.status,
      error?.code,
      retryAfter,
    );
  }

  return payload.data;
}

/** Space Dock requests to stay within the free-plan request interval. */
async function waitForFreePlanSlot(): Promise<void> {
  const now = Date.now();
  const startAt = Math.max(now, nextRequestAt);
  nextRequestAt = startAt + minRequestGapMs;
  const waitMs = startAt - now;
  if (waitMs > 0) {
    await sleep(waitMs);
  }
}

/** Wait before a rate-limit retry or poll. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
