/**
 * Purpose: Emit opt-in, single-line diagnostic events for live workflows.
 * Edit: Add a scope or a safe field here before logging new workflow metadata.
 * Stability: Medium: logging must never contain tokens, cookies, message text, or file contents.
 * Debug: Set DEBUG_SCOPES=package,support (or * for every scope) in .env and restart.
 */

export type DebugScope =
  "startup" | "package" | "support" | "roblox" | "dock" | "verification" | "embed";

// Only these keys may leave a workflow through the debug logger. Add a key only
// for identifiers or numeric state that is safe to show in PM2 logs.
export type DebugFields = Partial<
  Record<
    | "interactionId"
    | "userId"
    | "ticketId"
    | "packageId"
    | "orderId"
    | "assetId"
    | "channelId"
    | "status"
    | "phase"
    | "reasonCode"
    | "count"
    | "available"
    | "reserved"
    | "activeReservations"
    | "retiredReservations"
    | "unclosedReservations"
    | "invalidShirts"
    | "excludedShirts"
    | "httpStatus"
    | "durationMs"
    | "errorCode",
    string | number | boolean
  >
>;

const safeKeys = new Set<keyof DebugFields>([
  "interactionId",
  "userId",
  "ticketId",
  "packageId",
  "orderId",
  "assetId",
  "channelId",
  "status",
  "phase",
  "reasonCode",
  "count",
  "available",
  "reserved",
  "activeReservations",
  "retiredReservations",
  "unclosedReservations",
  "invalidShirts",
  "excludedShirts",
  "httpStatus",
  "durationMs",
  "errorCode",
]);

// Debug values are short identifiers, fixed event names, or finite counts.
// Restrict strings as well as keys so a future call cannot dump a response body.
function safeValue(value: unknown): value is string | number | boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  return typeof value === "string" && value.length <= 80 && /^[a-zA-Z0-9_. -]+$/.test(value);
}

/** Return true only when the named scope has been enabled by the operator. */
export function debugEnabled(scope: DebugScope): boolean {
  const scopes =
    process.env.DEBUG_SCOPES?.split(",").map((item) => item.trim().toLowerCase()) ?? [];
  return scopes.includes("*") || scopes.includes(scope);
}

/** Log safe metadata as JSON so one PM2 line describes one event. */
export function debugEvent(scope: DebugScope, event: string, fields: DebugFields = {}): void {
  if (!debugEnabled(scope)) return;
  if (!/^[a-z][a-z0-9_]*$/.test(event)) throw new Error("Invalid debug event name.");

  const details: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (safeKeys.has(key as keyof DebugFields) && safeValue(value)) {
      details[key] = value;
    }
  }

  console.log(
    JSON.stringify({ level: "debug", scope, event, at: new Date().toISOString(), ...details }),
  );
}

/** Extract a stable API or Discord error code without including an error message. */
export function errorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "UNKNOWN";
  const code = "code" in error ? error.code : undefined;
  if (typeof code === "number" && Number.isSafeInteger(code)) return String(code);
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  return error instanceof Error && /^[a-zA-Z]{1,40}$/.test(error.name) ? error.name : "UNKNOWN";
}
