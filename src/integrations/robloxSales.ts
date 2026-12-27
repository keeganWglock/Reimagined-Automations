/**
 * Purpose: Share Roblox group-sales requests across checkout and cookie checks.
 * Stability: High: never interpret rate limiting as a missing payment.
 * Data: Short-lived in-memory snapshots only; no credentials or sales data logged.
 */
import { createHash } from "node:crypto";
import { debugEvent } from "../core/debug.js";

export const salesPageSize = "100";
const requestSpacingMs = 5000;
const snapshotMs = 20000;
const historicalSnapshotMs = 60000;
const defaultCooldownMs = 60000;
const maxSnapshots = 32;

type Snapshot = { response: Response; until: number };
type SalesGateOptions = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetcher?: typeof fetch;
};

/** Parse Retry-After (seconds or HTTP date), with a conservative fallback. */
export function salesRetryDelay(value: string | null, now: number): number {
  if (value) {
    const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
    const delay = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(value) - now;
    if (Number.isFinite(delay) && delay >= 0)
      return Math.max(requestSpacingMs, delay);
  }
  return defaultCooldownMs;
}

/** A single queue prevents concurrent sales scans from competing for the same quota. */
export function createSalesGate(options: SalesGateOptions = {}) {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const snapshots = new Map<string, Snapshot>();
  let queue: Promise<unknown> = Promise.resolve();
  let nextRequestAt = 0;
  let limited: Snapshot | undefined;
  let consecutiveLimits = 0;

  return (url: string, cookie: string): Promise<Response> => {
    // Include the cookie's digest so a replacement credential never inherits cached access.
    const key = `${createHash("sha256").update(cookie).digest("hex")}:${url}`;
    const work = async (): Promise<Response> => {
      if (limited && now() < limited.until) {
        debugEvent("roblox", "sales_cooldown", {
          phase: "group_sales",
          httpStatus: 429,
        });
        return limited.response.clone();
      }
      limited = undefined;
      for (const [k, snapshot] of snapshots)
        if (snapshot.until <= now()) snapshots.delete(k);
      const cached = snapshots.get(key);
      if (cached) {
        debugEvent("roblox", "sales_cache_hit", { phase: "group_sales" });
        return cached.response.clone();
      }
      const wait = nextRequestAt - now();
      if (wait > 0) await sleep(wait);
      nextRequestAt = now() + requestSpacingMs;
      const response = await fetcher(url, {
        headers: { Cookie: `.ROBLOSECURITY=${cookie}` },
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      });
      if (response.status === 429) {
        // Do not retry here. All callers observe the same cooldown, even after a cookie change.
        consecutiveLimits += 1;
        const retryAfter = response.headers.get("retry-after");
        const delay = Math.max(
          salesRetryDelay(retryAfter, now()),
          retryAfter
            ? 0
            : Math.min(
                300000,
                defaultCooldownMs * 2 ** Math.min(consecutiveLimits - 1, 3),
              ),
        );
        // Materialize the small error body so the original stream can be consumed safely.
        const saved = new Response(await response.text(), {
          status: 429,
          headers: response.headers,
        });
        limited = { response: saved, until: now() + delay };
        snapshots.clear();
        debugEvent("roblox", "sales_rate_limited", {
          phase: "group_sales",
          httpStatus: 429,
          durationMs: delay,
        });
        return saved.clone();
      }
      if (!response.ok) return response;
      consecutiveLimits = 0;
      // Cache only complete, structurally valid sales results. Failed or malformed responses
      // must never be reused as evidence that a customer hasn't paid.
      const raw = await response.text();
      const saved = new Response(raw, {
        status: response.status,
        headers: response.headers,
      });
      let valid = false;
      try {
        valid = Array.isArray((JSON.parse(raw) as { data?: unknown }).data);
      } catch {
        /* caller validates */
      }
      if (valid) {
        const cursor = new URL(url).searchParams.get("cursor");
        if (snapshots.size >= maxSnapshots) {
          const first = snapshots.keys().next().value;
          if (first !== undefined) snapshots.delete(first);
        }
        snapshots.set(key, {
          response: saved,
          until: now() + (cursor ? historicalSnapshotMs : snapshotMs),
        });
        return saved.clone();
      }
      return saved;
    };
    const result = queue.then(work, work);
    queue = result.catch(() => undefined);
    return result;
  };
}

export const fetchGroupSales = createSalesGate();
