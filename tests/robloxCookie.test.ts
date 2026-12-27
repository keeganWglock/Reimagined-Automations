import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/core/config.ts";
import {
  handleRobloxCookieInteraction,
  paymentGroupAccessible,
  robloxCookieErrorPayload,
} from "../src/integrations/robloxCookie.ts";

test("cookie failure DM contains the requested Components V2 alert and update button", () => {
  const payload = robloxCookieErrorPayload();
  const container = payload.components[0];
  assert.ok(container);
  const components = container.toJSON();
  const serialized = JSON.stringify(components);
  assert.ok(serialized.includes("# Roblox Cookie Error"));
  assert.ok(serialized.includes("ROBLOX_COOKIE"));
  assert.ok(serialized.includes("roblox-cookie:update"));
  assert.equal(payload.flags[0], 32768); // MessageFlags.IsComponentsV2
});

test("cookie modal rejects header injection without saving or echoing the input", async () => {
  let response = "";
  const interaction = {
    user: { id: config.packages.robloxCookieOwnerDiscordId },
    guildId: null,
    isButton: () => false,
    deferReply: async () => undefined,
    editReply: async (message: string) => {
      response = message;
    },
    fields: { getTextInputValue: () => "bad-cookie\nInjected: value" },
  };
  await handleRobloxCookieInteraction(interaction as never);
  assert.match(response, /without spaces or extra cookie fields/);
  assert.ok(!response.includes("Injected"));
});

test("payment-group access check requests a supported sale page size", async () => {
  const previousFetch = globalThis.fetch;
  let requested = "";
  try {
    globalThis.fetch = async (input) => {
      requested = String(input);
      return new Response("{}", { status: 200 });
    };
    await paymentGroupAccessible("test-cookie");
    const url = new URL(requested);
    assert.equal(url.searchParams.get("limit"), "10");
    assert.equal(url.searchParams.get("transactionType"), "Sale");
  } finally {
    globalThis.fetch = previousFetch;
  }
});
