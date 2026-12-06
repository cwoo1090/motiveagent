import { accessScopeForUser } from "@shared/identity/access-scope";
import type * as Eve from "eve";
import type * as EveTools from "eve/tools";
import { describe, expect, it, vi } from "vitest";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";

vi.mock("eve", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof Eve>())
);
vi.mock("eve/tools", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveTools>())
);

import personalInfoMemory from "@agent/memory/personal_info";
import workstreamMemory from "@agent/memory/workstreams";
import calendar from "@agent/tools/calendar";
import contacts from "@agent/tools/contacts";
import gmail from "@agent/tools/gmail";
import messaging from "@agent/tools/messaging";
import schedules from "@agent/tools/schedules";
import vault from "@agent/tools/vault";
import watches from "@agent/tools/watches";

const groupedTools = [
  calendar,
  contacts,
  gmail,
  messaging,
  schedules,
  vault,
  watches,
];

describe("authored mode capability matrix", () => {
  it("keeps workspace tools discoverable in WebChat and directly callable in Linq", async () => {
    const linq = dynamicContext("linq-message");
    const web = dynamicContext("authjs", "channel:eve");
    await Promise.all(
      [gmail, calendar, contacts, schedules, vault, watches].map(
        async (group) => {
          const [webTools, linqTools] = await Promise.all([
            evaluateDynamic(group, web),
            evaluateDynamic(group, linq),
          ]);
          const names = Object.keys(linqTools ?? {}).toSorted();
          expect(names.length).toBeGreaterThan(0);
          expect(Object.keys(webTools ?? {}).toSorted()).toEqual(names);
          for (const name of names) {
            const original = dynamicTool(linqTools, name);
            const deferred = dynamicTool(webTools, name);
            expect(original.deferred).not.toBe(true);
            expect(deferred.deferred).toBe(true);
            expect(deferred.inputSchema).toBe(original.inputSchema);
          }
        }
      )
    );
  });

  it.each([
    { channel: "channel:eve" as const, deferred: true },
    { channel: "channel:telegram" as const, deferred: true },
    { channel: "channel:linq" as const, deferred: false },
  ])(
    "provides direct replies and selects auxiliary tool visibility for $channel",
    async ({ channel, deferred }) => {
      const original = dynamicContext("linq-message");
      const context = {
        ...original,
        channel: { ...original.channel, kind: channel },
      };
      const messageTools = await evaluateDynamic(messaging, context);
      const profile = await profileTools(context);
      expect(dynamicTool(messageTools, "share_contact").deferred === true).toBe(
        deferred
      );
      expect(profile?.update.deferred === true).toBe(deferred);
      expect(
        dynamicTool(messageTools, "react_to_message").deferred === true
      ).toBe(deferred);
      expect(dynamicTool(messageTools, "send_message").deferred).not.toBe(true);
    }
  );

  it("gives interactive turns the authored coordinator capabilities", async () => {
    expect(await authoredCapabilities("linq-message")).toEqual([
      "calendar-check-availability",
      "calendar-create-event",
      "calendar-list-events",
      "contacts-search",
      "gmail-read-thread",
      "gmail-search",
      "gmail-send",
      "gmail-update",
      "personal_info__update",
      "react_to_message",
      "read_connected_service",
      "request_vault_import",
      "request_vault_setup",
      "schedules-answer",
      "send_message",
      "share_contact",
      "vault_credential_delivery",
      "watches_create",
      "watches_list",
      "watches_update",
      "workstreams__find",
      "workstreams__forget",
      "workstreams__read",
      "workstreams__save",
    ]);
  });

  it("offers the same coordinator, workspace and memory tools in web and Telegram chats", async () => {
    expect(await authoredCapabilities("telegram", "channel:telegram")).toEqual(
      await authoredCapabilities("authjs", "channel:eve")
    );
  });

  it("gives scheduled workers read capabilities and a way to complete silently", async () => {
    expect(await authoredCapabilities("scheduled-worker")).toEqual([
      "calendar-check-availability",
      "calendar-list-events",
      "contacts-search",
      "gmail-read-thread",
      "gmail-search",
      "no_reply",
    ]);
  });

  it("gives independent research tasks workstream readers", async () => {
    expect(await authoredCapabilities("chat-task-worker")).toEqual([
      "workstreams__find",
      "workstreams__read",
    ]);
  });

  it("limits authored scheduled reporting tools to delivery or resuming its own run", async () => {
    expect(await authoredCapabilities("scheduled-result")).toEqual([
      "request_vault_setup",
      "schedules-answer",
      "send_message",
    ]);
  });
});

async function authoredCapabilities(
  authenticator: string,
  channel?: Eve.DynamicContext["channel"]["kind"]
) {
  const context = dynamicContext(authenticator, channel);
  const capabilities: string[] = [];

  const resolvedGroups = await Promise.all(
    groupedTools.map(async (definition) => {
      const resolved = await evaluateDynamic(definition, context);
      return resolved && !("execute" in resolved) ? Object.keys(resolved) : [];
    })
  );
  capabilities.push(...resolvedGroups.flat());

  const personalInfoTools = await profileTools(context);
  if (personalInfoTools) {
    capabilities.push(
      ...Object.keys(personalInfoTools).map((name) => `personal_info__${name}`)
    );
  }

  const workstreamTools = await workstreamMemory.provider.tools({
    abortSignal: new AbortController().signal,
    channel: context.channel,
    session: context.session,
    memory: {
      scope: {
        key: "workstreams-key",
        namespace: "workstreams",
        value: "personal:workspace",
      },
      slot: "workstreams",
    },
  });
  if (workstreamTools)
    capabilities.push(
      ...Object.keys(workstreamTools).map((name) => `workstreams__${name}`)
    );

  return capabilities.toSorted();
}

function dynamicContext(
  authenticator: string,
  channel: Eve.DynamicContext["channel"]["kind"] = "channel:linq"
) {
  if (channel === "channel:telegram") {
    const scope = accessScopeForUser("telegram:123");
    const user = {
      principalId: scope.userId,
      principalType: "user" as const,
      authenticator: "telegram-pilot",
      attributes: {
        workspaceId: scope.workspaceId,
        conversationChannel: "telegram",
        telegramInviteUserId: "123",
      },
    };
    return dynamicContextFor({
      auth: { current: user, initiator: user },
      channel: { kind: channel, metadata: {} },
      sessionId: "session-1",
    });
  }
  return dynamicContextFor({
    auth: {
      current: {
        attributes: { workspaceId: "personal:workspace" },
        authenticator,
        principalId: "user-1",
        principalType: "user",
      },
      initiator: null,
    },
    channel: { kind: channel, metadata: {} },
    sessionId: "session-1",
  });
}

function profileTools(context: ReturnType<typeof dynamicContext>) {
  return personalInfoMemory.provider.tools({
    abortSignal: new AbortController().signal,
    channel: context.channel,
    session: context.session,
    memory: {
      scope: {
        key: "personal-info-key",
        namespace: "openinstinct-personal-info-v1",
        value: "personal:workspace",
      },
      slot: "personal_info",
    },
  });
}
