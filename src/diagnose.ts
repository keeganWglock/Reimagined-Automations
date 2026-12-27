/**
 * Purpose: Check local or VPS setup without contacting Discord, Dock, or Roblox.
 * Edit: Add a check when a new required file or setting is introduced.
 * Stability: Low: read-only checks; never print credential values or customer content.
 * Debug: Run `npm run diagnose` in the project root before reading PM2 logs.
 */
import "dotenv/config";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { config } from "./core/config.js";
import { hasExternalDataDirectory, projectPath } from "./core/state.js";
import {
  inspectPackageStorage,
  inspectPaymentShirts,
} from "./commerce/packages.js";
import { reservedOrderShirtIds, loadOrders } from "./commerce/orderStore.js";
import { freeRotationShirts } from "./commerce/paymentPool.js";

const templateNames = [
  "packageRequestMessage.json",
  "packageApproveMessage.json",
  "packageDenialMessage.json",
  "packageDeliveryMessage.json",
] as const;

/** Read a saved JSON file while distinguishing absence from malformed JSON. */
function jsonFile(file: string): {
  found: boolean;
  value?: unknown;
  invalid?: boolean;
} {
  if (!existsSync(file)) return { found: false };
  try {
    return { found: true, value: JSON.parse(readFileSync(file, "utf8")) };
  } catch {
    return { found: true, invalid: true };
  }
}

/** Report a check without ever including its underlying secret or JSON content. */
function report(label: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "OK" : "CHECK"} ${label}: ${detail}`);
}

const envPath = projectPath(".env");
const envMode = existsSync(envPath)
  ? statSync(envPath).mode & 0o777
  : undefined;
report(
  "environment file",
  envMode !== undefined && (envMode & 0o077) === 0,
  envMode === undefined ? "missing" : `permissions ${envMode.toString(8)}`,
);
const enabledScopes = (process.env.DEBUG_SCOPES ?? "")
  .split(",")
  .map((scope) => scope.trim())
  .filter((scope) =>
    [
      "*",
      "startup",
      "package",
      "support",
      "roblox",
      "dock",
      "verification",
      "embed",
    ].includes(scope),
  );
report("debug scopes", true, enabledScopes.join(",") || "off");

// Only presence is reported. The saved Roblox cookie takes precedence over .env.
for (const [label, ready] of [
  ["Discord token", !!(process.env.DISCORD_TOKEN || process.env.BOT_TOKEN)],
  ["Dock settings", !!(process.env.DOCK_API_KEY && process.env.DOCK_PID)],
  ["Cookie API", !!process.env.COOKIE_API_KEY],
  [
    "Cookie API bot token mode",
    process.env.COOKIE_API_USE_DIRECT_TOKEN === "true",
  ],
  [
    "Roblox cookie",
    existsSync(projectPath("data", "roblox-cookie.txt")) ||
      !!(process.env.ROBLOX_COOKIE || process.env.ROBLOX_SECURITY_COOKIE),
  ],
] as const)
  report(label, ready, ready ? "configured" : "missing");

// Templates are editable JSON in data/. Startup recreates a missing default.
for (const name of templateNames) {
  const file = jsonFile(projectPath("data", name));
  const object =
    file.value && typeof file.value === "object" && !Array.isArray(file.value)
      ? (file.value as Record<string, unknown>)
      : undefined;
  const required =
    name === "packageRequestMessage.json"
      ? ["title", "body", "buttonLabel"]
      : ["title", "body"];
  const valid =
    !!object &&
    required.every(
      (key) =>
        typeof object[key] === "string" && !!(object[key] as string).trim(),
    );
  report(
    name,
    valid,
    !file.found
      ? "missing; startup will restore default"
      : file.invalid
        ? "invalid JSON"
        : valid
          ? "valid"
          : "missing required text fields",
  );
}

// Count records and reservations only; do not print customer or order details.
try {
  const storage = await inspectPackageStorage();
  report(
    "package persistence",
    storage.exists && storage.missingFiles === 0,
    `${storage.directory}; ${storage.approved} approved, ${storage.sold} sold, ${storage.pending} pending; ${storage.missingFiles} approved listings missing files${storage.exists ? "" : "; ledger absent"}`,
  );
} catch {
  report(
    "package persistence",
    false,
    "ledger unavailable; check the configured runtime directory",
  );
}
const packages = jsonFile(projectPath("data", "packages.json"));
if (packages.invalid) report("package store", false, "invalid JSON");
else if (hasExternalDataDirectory && !packages.found) {
  report(
    "package store",
    false,
    "persistent ledger missing; checkout is blocked until restored",
  );
} else {
  type StoredOrders = Parameters<typeof inspectPaymentShirts>[0];
  const store = packages.value as
    { packages?: Record<string, unknown>; orders?: StoredOrders } | undefined;
  const orders = store?.orders ?? {};
  const pool = inspectPaymentShirts(orders);
  report(
    "package store",
    packages.found,
    `${Object.keys(store?.packages ?? {}).length} listings, ${Object.keys(orders).length} orders${packages.found ? "" : "; ledger absent"}`,
  );
  try {
    const reserved = await reservedOrderShirtIds();
    const available = freeRotationShirts(pool.availableUrls, reserved);
    report(
      "payment shirts",
      available.length > 0,
      `${available.length}/${config.packages.paymentShirtUrls.length} available across packages and orders; ${pool.active} package active, ${pool.retired} package retired, ${pool.unclosed} package unclosed, ${reserved.size} order reserved`,
    );
    const serviceOrders = await loadOrders();
    report(
      "service orders",
      true,
      `${Object.keys(serviceOrders.orders).length} records; ${Object.entries(
        serviceOrders.statuses,
      )
        .map(([name, status]) => `${name}: ${status}`)
        .join(", ")}`,
    );
  } catch {
    report(
      "payment shirts",
      false,
      "service order store unreadable; checkout must stay reserved",
    );
  }
}

const tickets = jsonFile(projectPath("data", "supportTickets.json"));
if (tickets.invalid) report("support tickets", false, "invalid JSON");
else {
  const values = Object.values(
    (tickets.value ?? {}) as Record<
      string,
      { status?: string; closeRequested?: boolean }
    >,
  );
  report(
    "support tickets",
    true,
    `${values.filter((ticket) => ticket.status === "open").length} open, ${values.filter((ticket) => ticket.status === "open" && ticket.closeRequested).length} awaiting closure`,
  );
}

// Verify the four panel banners resolved from the current source tree.
for (const [label, relative] of Object.entries(config.assets).filter(
  ([, value]) => typeof value === "string" && value.endsWith(".webp"),
)) {
  report(
    `asset ${label}`,
    existsSync(projectPath(relative)),
    existsSync(projectPath(relative))
      ? "present"
      : `missing ${path.basename(relative)}`,
  );
}
