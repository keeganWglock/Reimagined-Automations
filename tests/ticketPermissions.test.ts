import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  type TextChannel,
} from "discord.js";
import { config } from "../src/core/config.ts";
import {
  managementTicketOverwrites,
  syncTicketManagementAccess,
  freezeTicketManagementAccess,
  ticketManagementRoles,
} from "../src/core/ticketPermissions.ts";
import { assertCanClose } from "../src/commerce/orders.ts";
import type { ServiceOrder } from "../src/commerce/orderStore.ts";

const ids = ["1585424977153228800", "1585424977874784337"];

test("management ticket overwrites grant speaking and viewing to both configured roles without command or administrative privileges", () => {
  assert.deepEqual(ticketManagementRoles, ids);
  for (const overwrite of managementTicketOverwrites()) {
    assert.equal(overwrite.type, OverwriteType.Role);
    const allowed = new PermissionsBitField(overwrite.allow);
    assert.ok(allowed.has(PermissionFlagsBits.SendMessages));
    assert.ok(allowed.has(PermissionFlagsBits.SendMessagesInThreads));
    assert.ok(allowed.has(PermissionFlagsBits.ViewChannel));
    assert.ok(allowed.has(PermissionFlagsBits.ReadMessageHistory));
    assert.ok(
      !allowed.any([
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ManageRoles,
        PermissionFlagsBits.Administrator,
      ]),
    );
    // Discord combines role denies, then role allows: the department's speaking
    // denial does not override the separate Manager/Supervisor role allowance.
    const departmentDeny =
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.SendMessagesInThreads;
    assert.ok(
      new PermissionsBitField((0n & ~departmentDeny) | allowed.bitfield).has(
        departmentDeny,
      ),
    );
  }
});

function fixture(guildId: string = config.guildId) {
  const changes: {
    id: string;
    options: Record<string, boolean>;
    type: OverwriteType;
  }[] = [];
  const cache = new Map<
    string,
    {
      type: OverwriteType;
      allow: PermissionsBitField;
      deny: PermissionsBitField;
    }
  >();
  for (const overwrite of managementTicketOverwrites()) {
    cache.set(String(overwrite.id), {
      type: OverwriteType.Role,
      allow: new PermissionsBitField(overwrite.allow),
      deny: new PermissionsBitField(),
    });
  }
  // A previously restricted manager must be upgraded; an already correct
  // supervisor and other existing channel overwrites must remain untouched.
  cache.get(ids[0]!)!.allow.remove(PermissionFlagsBits.SendMessages);
  cache.get(ids[0]!)!.deny.add(PermissionFlagsBits.SendMessages);
  cache.set("department", {
    type: OverwriteType.Role,
    allow: new PermissionsBitField(PermissionFlagsBits.ViewChannel),
    deny: new PermissionsBitField(PermissionFlagsBits.SendMessages),
  });
  const channel = {
    guildId,
    permissionOverwrites: {
      cache,
      edit: async (
        id: string,
        options: Record<string, boolean>,
        meta: { type: OverwriteType },
      ) => {
        changes.push({ id, options, type: meta.type });
      },
    },
  } as unknown as TextChannel;
  return { channel, changes, cache };
}

test("existing ticket sync repairs only missing management permissions and rejects another guild", async () => {
  const { channel, changes, cache } = fixture();
  await syncTicketManagementAccess(channel);
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.id, ids[0]);
  assert.equal(changes[0]?.options.SendMessages, true);
  assert.equal(changes[0]?.options.ViewChannel, true);
  assert.equal(changes[0]?.type, OverwriteType.Role);
  assert.ok(
    cache.get("department")?.deny.has(PermissionFlagsBits.SendMessages),
  );
  const foreign = fixture("another-guild");
  await assert.rejects(
    syncTicketManagementAccess(foreign.channel),
    /configured guild/,
  );
  assert.equal(foreign.changes.length, 0);
});

test("order transcript closure still freezes managers and supervisors", async () => {
  const { channel, changes } = fixture();
  await freezeTicketManagementAccess(channel);
  assert.deepEqual(
    changes.map((c) => c.id),
    ids,
  );
  for (const change of changes) {
    assert.equal(change.type, OverwriteType.Role);
    assert.deepEqual(change.options, {
      SendMessages: false,
      SendMessagesInThreads: false,
    });
  }
});

test("management speaking access alone does not authorize closing a claimed order", () => {
  const order = {
    owner: "customer",
    designer: "assigned-designer",
    service: "Development",
    status: "claimed",
  } as ServiceOrder;
  for (const role of ids) {
    const member = {
      user: { id: "manager-or-supervisor" },
      member: { roles: [role] },
    } as unknown as Parameters<typeof assertCanClose>[0];
    assert.throws(() => assertCanClose(member, order), /authorized staff/);
  }
});
