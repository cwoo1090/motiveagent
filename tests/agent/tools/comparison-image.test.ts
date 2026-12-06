import { prepareCalculatedImage } from "@agent/lib/comparison-image/prepare";
import {
  canPrepareComparisonImage,
  comparisonPrincipal,
} from "@agent/lib/comparison-image/selection";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { viewOf } from "@tests/helpers/session-view";
import { expect, it, vi } from "vitest";
import type * as EveTools from "eve/tools";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import { registerComparisonImage } from "@db/services/comparison-images";
import { renderComparisonImage } from "@db/services/comparison-image/render";
import { comparisonImage } from "@shared/chat/comparison-image/contract";
import imageTool from "@agent/tools/prepare_comparison_image";
import finish from "@agent/tools/finish-chat-task";
import messaging from "@agent/tools/messaging";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock("@db/services/comparison-images", () => ({
  registerComparisonImage: vi.fn<typeof registerComparisonImage>(),
}));
vi.mock("@db/services/comparison-image/render", () => ({
  renderComparisonImage: vi.fn<typeof renderComparisonImage>(),
}));

const imageId = "12345678-1234-4567-8123-123456789abc";
const spec = {
  kind: "bar",
  title: "3분기 이익률",
  focus: "나루",
  data: {
    columns: ["기업", "영업이익률 (%)"],
    rows: [
      ["한빛", 12],
      ["나루", 15],
      ["소담", -5],
      ["다온", 0],
      ["모아", null],
    ],
  },
};
it.each(["main", "worker"])(
  "delivers the complete %s answer with rendering still blocked",
  async (role) => {
    const worker = role === "worker";
    const caller = {
      principalType: "user" as const,
      principalId: "user-1",
      authenticator: worker ? "chat-task-worker" : "authjs",
      attributes: { workspaceId: "workspace-1" },
    };
    const options = {
      auth: { current: caller, initiator: caller },
      channel: {
        kind: worker
          ? ("channel:chat-task" as const)
          : ("channel:eve" as const),
        metadata: {},
      },
    };
    const ctx = dynamicContextFor(options),
      execute = toolContextFor(options);
    vi.mocked(registerComparisonImage).mockResolvedValue(imageId);
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(renderComparisonImage).mockReturnValue(gate.promise);
    try {
      const image = dynamicTool(
        await evaluateDynamic(imageTool, ctx),
        "prepare_comparison_image"
      );
      const name = worker ? "finish-chat-task" : "send_message";
      const final = dynamicTool(
        worker
          ? await evaluateDynamic(finish, ctx)
          : await evaluateDynamic(messaging, ctx),
        name
      );
      const text = "나루 15%, 한빛 12%로 나루가 3%p 높아요. 모아는 미공개예요.";
      const link = "https://example.org/report";
      const [receipt, answer] = await Promise.all([
        image.execute(spec, execute),
        final.execute(
          worker
            ? { answer: text, keySources: [link], followUp: null }
            : {
                kind: "message",
                purpose: "final",
                text,
                keySources: [link],
                followUp: null,
              },
          execute
        ),
      ]);
      expect(receipt).toEqual({ comparisonImageId: imageId });
      expect(renderComparisonImage).toHaveBeenCalledWith(
        { userId: "user-1", workspaceId: "workspace-1" },
        imageId
      );
      expect(JSON.stringify(answer)).toContain("3%p");
      expect(JSON.stringify(answer)).toContain("미공개");
      expect(JSON.stringify(answer)).toContain(link);
    } finally {
      gate.resolve(undefined);
    }
  }
);

it("rejects inconsistent shapes, missing focus, mixed units and non-numeric bars", () => {
  expect(comparisonImage.safeParse(spec).success).toBe(true);
  for (const rows of [
    [["A", 1], ["B"]],
    [
      ["A", "2%"],
      ["B", 1],
    ],
    [
      ["A", "gap"],
      ["B", 0],
    ],
    [
      ["A", 1],
      ["A", 2],
    ],
  ]) {
    expect(
      comparisonImage.safeParse({
        ...spec,
        focus: undefined,
        data: { ...spec.data, rows },
      }).success
    ).toBe(false);
  }
  expect(
    comparisonImage.safeParse({ ...spec, focus: "no such row" }).success
  ).toBe(false);
});

it.each(["main", "worker"])(
  "reuses the measured rows in a single %s final tool call",
  async (role) => {
    const worker = role === "worker";
    const principal = {
      principalType: "user" as const,
      principalId: "user-1",
      authenticator: worker ? "chat-task-worker" : "authjs",
      attributes: { workspaceId: "workspace-1" },
    };
    const options = {
      auth: { current: principal, initiator: principal },
      channel: {
        kind: worker
          ? ("channel:chat-task" as const)
          : ("channel:eve" as const),
        metadata: {},
      },
    };
    const run = { turnId: "turn-1", runId: "run-1" };
    const view = viewOf([
      [
        {
          type: "model.requested",
          scope: run,
          data: { runId: run.runId, owner: { turnId: run.turnId } },
        },
      ],
      [
        {
          type: "call.requested",
          scope: run,
          data: {
            callId: "calc",
            capability: { kind: "tool", name: "run_python" },
            owner: { runId: run.runId },
            input: {},
          },
        },
      ],
      [
        {
          type: "call.settled",
          scope: run,
          data: {
            callId: "calc",
            outcome: "completed",
            output: { status: "ok", result: { table: spec.data } },
          },
        },
      ],
    ]);
    const ctx = dynamicContextFor({ ...options, view });
    const base = toolContextFor(options);
    const execution = {
      ...base,
      session: {
        ...base.session,
        turn: { ...base.session.turn, id: run.turnId },
      },
    };
    const final = dynamicTool(
      worker
        ? await evaluateDynamic(finish, ctx)
        : await evaluateDynamic(messaging, ctx),
      worker ? "finish-chat-task" : "send_message"
    );
    const text = "나루가 한빛보다 3%p 높아요.";
    const message = worker
      ? { answer: text, followUp: null }
      : { kind: "message", purpose: "final", text, followUp: null };
    vi.mocked(registerComparisonImage).mockResolvedValue(imageId);
    vi.mocked(renderComparisonImage).mockResolvedValue(undefined);
    const result = await final.execute(
      { ...message, visual: "bar:나루" },
      execution
    );
    expect(result).toMatchObject({
      comparisonImageId: imageId,
      ...(worker ? { answer: text } : { text }),
    });
    expect(registerComparisonImage).toHaveBeenLastCalledWith(
      { workspaceId: "workspace-1", userId: "user-1" },
      base.session.id,
      base.callId,
      expect.objectContaining({ kind: "bar", focus: "나루", data: spec.data })
    );
  }
);

it.each(["main", "worker"])(
  "offers visual creation on the first step to an authenticated Telegram %s",
  async (role) => {
    const privateScope = accessScopeForUser("telegram:12345"),
      worker = role === "worker";
    const principal = {
      principalType: "user" as const,
      principalId: privateScope.userId,
      authenticator: worker ? "chat-task-worker" : "telegram-pilot",
      attributes: {
        workspaceId: privateScope.workspaceId,
        conversationChannel: "telegram",
        telegramInviteUserId: "12345",
      },
    };
    const options = {
      auth: { current: principal, initiator: principal },
      channel: {
        kind: worker
          ? ("channel:chat-task" as const)
          : ("channel:telegram" as const),
        metadata: {},
      },
    };
    const context = dynamicContextFor(options);
    expect(canPrepareComparisonImage(context)).toBe(true);
    const image = dynamicTool(
      await evaluateDynamic(imageTool, context),
      "prepare_comparison_image"
    );
    expect(image.deferred).toBe(false);
    vi.mocked(registerComparisonImage).mockResolvedValue(imageId);
    vi.mocked(renderComparisonImage).mockResolvedValue(undefined);
    expect(await image.execute(spec, toolContextFor(options))).toEqual({
      comparisonImageId: imageId,
    });
    expect(registerComparisonImage).toHaveBeenLastCalledWith(
      privateScope,
      expect.any(String),
      expect.any(String),
      spec
    );
    const other = {
      ...principal,
      attributes: { ...principal.attributes, workspaceId: "another-workspace" },
    };
    expect(
      comparisonPrincipal(
        dynamicContextFor({
          ...options,
          auth: { current: other, initiator: other },
        })
      )
    ).toBeNull();
  }
);

it("stops offering a second visual only after this turn has issued an image", () => {
  const owner = accessScopeForUser("better-auth:visual-lifecycle-test");
  const actor = {
    principalType: "user" as const,
    principalId: owner.userId,
    authenticator: "authjs",
    attributes: { workspaceId: owner.workspaceId },
  };
  const run = { turnId: "turn-1", runId: "run-1" };
  const view = viewOf([
    [
      {
        type: "model.requested",
        scope: run,
        data: { runId: run.runId, owner: { turnId: run.turnId } },
      },
    ],
    [
      {
        type: "call.requested",
        scope: run,
        data: {
          callId: "picture",
          capability: { kind: "tool", name: "prepare_comparison_image" },
          owner: { runId: run.runId },
          input: {},
        },
      },
    ],
    [
      {
        type: "call.settled",
        scope: run,
        data: {
          callId: "picture",
          outcome: "completed",
          output: { comparisonImageId: imageId },
        },
      },
    ],
  ]);
  const ctx = dynamicContextFor({
    auth: { current: actor, initiator: actor },
    view,
  });
  expect(canPrepareComparisonImage(ctx)).toBe(false);
  expect(
    canPrepareComparisonImage({
      ...ctx,
      turn: { id: "turn-2", status: "running", input: [] },
    })
  ).toBe(true);
  expect(canPrepareComparisonImage({ ...ctx, turn: null })).toBe(false);
});

it("reports an unqueued visual when a calculated table has extra headers", async () => {
  const receipt = await prepareCalculatedImage(
    toolContextFor(),
    { kind: "line", title: "처리 결과" },
    {
      table: {
        columns: ["기간", "건수", "변화"],
        rows: [
          ["1주", 2],
          ["2주", 3],
        ],
      },
    }
  );
  expect("visual_delivery" in receipt && receipt.visual_delivery).toContain(
    "No image was queued"
  );
  expect(receipt).not.toHaveProperty("comparisonImageId");
});
