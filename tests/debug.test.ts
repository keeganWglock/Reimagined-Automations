import assert from "node:assert/strict";
import { test } from "node:test";
import { debugEvent, errorCode } from "../src/core/debug.ts";

test("diagnostic events only include approved metadata fields", () => {
  const oldScopes = process.env.DEBUG_SCOPES;
  const oldLog = console.log;
  const lines: string[] = [];
  process.env.DEBUG_SCOPES = "package";
  console.log = (line: string) => {
    lines.push(line);
  };
  try {
    debugEvent("package", "shirt_pool_checked", {
      orderId: "order-1",
      available: 10,
      phase: "bad\nsecret",
      cookie: "must-not-appear",
    } as Parameters<typeof debugEvent>[2]);
    debugEvent("support", "ticket_closed", { ticketId: "ticket-1" });
  } finally {
    console.log = oldLog;
    if (oldScopes === undefined) delete process.env.DEBUG_SCOPES;
    else process.env.DEBUG_SCOPES = oldScopes;
  }
  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.ok(line);
  const event = JSON.parse(line) as Record<string, unknown>;
  assert.equal(event.orderId, "order-1");
  assert.equal(event.available, 10);
  assert.equal(event.cookie, undefined);
  assert.equal(event.phase, undefined);
  assert.equal(line.includes("must-not-appear"), false);
});

test("error codes omit arbitrary API error messages", () => {
  assert.equal(errorCode({ code: 50013, message: "secret" }), "50013");
  assert.equal(errorCode({ code: "INVALID_SESSION", message: "secret" }), "INVALID_SESSION");
  assert.equal(errorCode(new Error("secret")), "Error");
  assert.equal(errorCode({ code: "secret token" }), "UNKNOWN");
});
