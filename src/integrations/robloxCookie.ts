/**
 * Purpose: Store the Roblox cookie privately, check its health, and let the owner replace it by DM.
 * Edit: Change the owner ID in core/config.ts; keep cookie values out of messages and logs.
 * Stability: High: this module handles an account credential and live payment access.
 * Data: data/roblox-cookie.txt; .env is the initial fallback.
 * Debug: Check authenticated-user and group-sales status; never print the cookie.
 */
import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  ModalBuilder,
  SeparatorBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Client,
  type Interaction,
  type ModalSubmitInteraction,
} from "discord.js";
import { appendFooter, footerFile } from "../core/branding.js";
import { config } from "../core/config.js";
import { debugEvent } from "../core/debug.js";
import { projectPath } from "../core/state.js";
import { fetchGroupSales, salesPageSize } from "./robloxSales.js";

const cookiePath = projectPath("data", "roblox-cookie.txt");
const updateButtonId = "roblox-cookie:update";
const updateModalId = "roblox-cookie:submit";
const cookieInputId = "cookie";
const healthCheckMs = 10 * 60 * 1000;

let currentCookie: string | undefined;
let cookieLoaded = false;
let alertSent = false;
let alertInFlight = false;
let monitorClient: Client | undefined;

/** Reject malformed input before it can be used in an HTTP Cookie header. */
function normalizeCookie(input: string): string {
  const cookie = input.trim().replace(/^\.ROBLOSECURITY=/i, "");
  if (
    cookie.length < 20 ||
    cookie.length > 4000 ||
    /[\s;\r\n\x00-\x1f\x7f]/.test(cookie)
  ) {
    throw new Error(
      "Paste one Roblox cookie value without spaces or extra cookie fields.",
    );
  }
  return cookie;
}

/** Load a modal-updated cookie first, then fall back to the initial environment setting. */
export async function getRobloxCookie(): Promise<string | undefined> {
  if (!cookieLoaded) {
    try {
      currentCookie = normalizeCookie(await readFile(cookiePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const fromEnvironment =
        process.env.ROBLOX_COOKIE ?? process.env.ROBLOX_SECURITY_COOKIE;
      currentCookie = fromEnvironment
        ? normalizeCookie(fromEnvironment)
        : undefined;
    }
    cookieLoaded = true;
  }
  return currentCookie;
}

/** Check whether Roblox accepts a cookie without exposing its value in errors. */
class CookieCheckError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function authenticatedUser(
  cookie: string,
): Promise<{ id: number; name: string }> {
  let response: Response;
  try {
    response = await fetch("https://users.roblox.com/v1/users/authenticated", {
      headers: { Cookie: `.ROBLOSECURITY=${cookie}` },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new Error("Roblox could not be reached. The cookie was not changed.");
  }
  if (!response.ok)
    throw new CookieCheckError(
      `Roblox rejected the cookie check (HTTP ${response.status}). The cookie was not changed.`,
      response.status,
    );
  const user = (await response.json()) as { id?: number; name?: string };
  if (
    !Number.isSafeInteger(user.id) ||
    !user.name ||
    !/^[A-Za-z0-9_]{3,20}$/.test(user.name)
  ) {
    throw new Error(
      "Roblox did not return an authenticated user. The cookie was not changed.",
    );
  }
  return { id: user.id!, name: user.name };
}

/** Confirm the replacement can read payment-group sales before accepting it. */
export async function paymentGroupAccessible(cookie: string): Promise<void> {
  let response: Response;
  try {
    const query = new URLSearchParams({
      transactionType: "Sale",
      limit: salesPageSize,
      sortOrder: "Desc",
    });
    response = await fetchGroupSales(
      `https://economy.roblox.com/v2/groups/${config.packages.paymentGroupId}/transactions?${query}`,
      cookie,
    );
  } catch {
    throw new Error(
      "Roblox payment-group sales could not be reached. The cookie was not changed.",
    );
  }
  if (!response.ok)
    throw new CookieCheckError(
      `This cookie cannot read payment-group sales (HTTP ${response.status}). The cookie was not changed.`,
      response.status,
    );
}

/** Validate and atomically save a replacement cookie with owner-only file permissions. */
async function replaceRobloxCookie(input: string): Promise<string> {
  const cookie = normalizeCookie(input);
  const user = await authenticatedUser(cookie);
  await paymentGroupAccessible(cookie);
  await mkdir(path.dirname(cookiePath), { recursive: true });
  const temporary = `${cookiePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${cookie}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, cookiePath);
  } catch {
    await unlink(temporary).catch(() => undefined);
    throw new Error(
      "The cookie was verified but could not be saved. The previous cookie is still in use.",
    );
  }
  currentCookie = cookie;
  cookieLoaded = true;
  alertSent = false;
  return user.name;
}

/** Build the private Components V2 alert requested by the owner. */
export function robloxCookieErrorPayload() {
  const container = new ContainerBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("# Roblox Cookie Error"),
    )
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        "The bot can no longer fetch from `ROBLOX_COOKIE` please update it using the button below",
      ),
    )
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true))
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(updateButtonId)
          .setLabel("Update Roblox Cookie")
          .setStyle(ButtonStyle.Primary),
      ),
    );
  appendFooter(container);
  return {
    flags: [MessageFlags.IsComponentsV2] as const,
    components: [container],
    files: [footerFile()],
  };
}

/** Report one DM per failure episode; never include the cookie or HTTP response body. */
export async function reportRobloxCookieFailure(): Promise<void> {
  if (alertSent || alertInFlight || !monitorClient) return;
  alertInFlight = true;
  try {
    const owner = await monitorClient.users.fetch(
      config.packages.robloxCookieOwnerDiscordId,
    );
    await owner.send(robloxCookieErrorPayload());
    alertSent = true;
    debugEvent("roblox", "cookie_alert_sent", {
      userId: config.packages.robloxCookieOwnerDiscordId,
    });
  } catch {
    console.warn(
      "Could not deliver the Roblox cookie error DM to the configured owner.",
    );
  } finally {
    alertInFlight = false;
  }
}

/** A successful authenticated request ends the current failure episode. */
export function noteRobloxCookieSuccess(): void {
  alertSent = false;
}

/** Probe cookie validity at startup and periodically, even when nobody is checking out. */
export function startRobloxCookieMonitor(client: Client): void {
  monitorClient = client;
  const check = async () => {
    try {
      const cookie = await getRobloxCookie();
      if (!cookie) {
        await reportRobloxCookieFailure();
        return;
      }
      await authenticatedUser(cookie);
      await paymentGroupAccessible(cookie);
      noteRobloxCookieSuccess();
      debugEvent("roblox", "cookie_health_ok", { phase: "group_sales" });
    } catch (error) {
      if (error instanceof CookieCheckError && error.status === 429) {
        debugEvent("roblox", "cookie_health_deferred", {
          phase: "group_sales",
          httpStatus: 429,
        });
        return; // A rate limit is not evidence that the cookie is invalid.
      }
      debugEvent("roblox", "cookie_health_failed", { phase: "group_sales" });
      await reportRobloxCookieFailure();
    }
  };
  void check();
  const timer = setInterval(() => void check(), healthCheckMs);
  timer.unref();
}

/** Route only the owner's DM button and modal to the secret-update flow. */
export function isRobloxCookieInteraction(interaction: Interaction): boolean {
  return (
    (interaction.isButton() || interaction.isModalSubmit()) &&
    (interaction.customId === updateButtonId ||
      interaction.customId === updateModalId)
  );
}

/** Open the modal or validate and install the replacement cookie. */
export async function handleRobloxCookieInteraction(
  interaction: ButtonInteraction | ModalSubmitInteraction,
): Promise<void> {
  if (
    interaction.user.id !== config.packages.robloxCookieOwnerDiscordId ||
    interaction.guildId
  ) {
    await interaction.reply({
      content: "This update is available only in the owner's DM.",
      flags: [MessageFlags.Ephemeral],
    });
    return;
  }
  if (interaction.isButton()) {
    const modal = new ModalBuilder()
      .setCustomId(updateModalId)
      .setTitle("Update Roblox Cookie")
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId(cookieInputId)
            .setLabel("ROBLOX_COOKIE")
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setMinLength(20)
            .setMaxLength(4000),
        ),
      );
    await interaction.showModal(modal);
    return;
  }
  // This modal is DM-only, so its confirmation stays private without an ephemeral flag.
  await interaction.deferReply();
  try {
    const username = await replaceRobloxCookie(
      interaction.fields.getTextInputValue(cookieInputId),
    );
    debugEvent("roblox", "cookie_replaced", { userId: interaction.user.id });
    await interaction.editReply(
      `Roblox cookie updated and verified for **${username}**. The bot is using it now.`,
    );
  } catch (error) {
    await interaction.editReply(
      error instanceof Error
        ? error.message
        : "Unable to verify or save the cookie. The previous cookie is still in use.",
    );
  }
}