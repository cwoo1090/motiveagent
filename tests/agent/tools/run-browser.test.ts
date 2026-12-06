import {
  browserDecisionDone,
  browserDecisionQuestion,
} from "@agent/lib/browser-decision";
import type {
  AgentMessageResult,
  AgentResponse,
  AgentSendOptions,
  AgentSession,
  WorkflowServeCall,
  WorkflowServeContext,
} from "eve/tools";
import type { JsonValue } from "eve/events";
import { describe, expect, it, vi } from "vitest";
import runBrowser from "@agent/tools/run_browser";
import { issueBrowserInputHandoff } from "@agent/subagents/browser-agent/lib/handoff";
import { applyChatDecision } from "@agent/subagents/browser-agent/lib/live-handoff";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("eve/workflow", () => ({
  sleep: () => new Promise<void>(() => undefined),
}));

const takeover = vi.hoisted(() => ({
  stream: vi.fn<() => object[]>(),
  list: vi.fn<() => Promise<{ sessionId: string }[]>>(),
  retrieve:
    vi.fn<
      () => Promise<{ session_id: string; browser_live_view_url: string }>
    >(),
}));
vi.mock("eve/server", () => ({
  sessions: { attach: () => ({ stream: takeover.stream }) },
}));
vi.mock("@db/services/browsers", () => ({
  listHandoffBrowsers: takeover.list,
}));
vi.mock("@agent/subagents/browser-agent/lib/kernel", () => ({
  kernel: { browsers: { retrieve: takeover.retrieve } },
}));

vi.mock(
  import("@agent/subagents/browser-agent/lib/live-handoff"),
  async (original) => ({
    ...(await original()),
    applyChatDecision: vi.fn<typeof applyChatDecision>(),
  })
);

type WorkerMessage = Parameters<AgentSession["send"]>[0];

const completion = {
  status: "success",
  message: "Verified the page heading.",
  images: [],
};

const outputSchema = {
  type: "object",
  required: ["images", "status", "message"],
  properties: {
    images: { type: "array", maxItems: 4 },
    status: {
      enum: ["success", "failure", "awaiting_login", "awaiting_browser_input"],
    },
  },
};

const missingCompletion = {
  data: undefined,
  error: {
    message:
      "The agent could not produce a result matching the requested schema.",
  },
  reply: "",
  sessionEnded: false,
  status: "failed",
} satisfies AgentMessageResult;

class ReceiveDrained extends Error {}

/**
 * Runs the serve loop over `calls` with a mocked worker session. The loop is
 * open-ended by design, so it ends when `receive()` has no more calls.
 */
async function serveCalls(
  calls: readonly WorkflowServeCall<{ message: string; handoff?: boolean }>[],
  results: readonly (AgentMessageResult | Error)[],
  auth?: WorkflowServeContext["session"]["auth"],
  interaction?: {
    channel?: WorkflowServeContext["channel"];
    answer: Awaited<ReturnType<WorkflowServeContext["ask"]>>;
  }
) {
  const queue = [...calls];
  const pending = [...results];
  const send = vi.fn<
    (
      message: WorkerMessage,
      options?: AgentSendOptions
    ) => Promise<AgentResponse>
  >(async () => {
    const next = pending.shift();
    if (!next) throw new Error("No worker result was scripted.");
    return {
      result: async () => {
        if (next instanceof Error) throw next;
        return next;
      },
    };
  });
  // SAFETY: The worker returns untyped JSON that run_browser parses itself, so
  // the mock's unparameterized output stands in for every requested TOutput.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- AgentSession.send is generic over the caller's output type.
  const session = { send } as AgentSession;
  const agent = vi.fn<WorkflowServeContext["agent"]>(() => session);
  const reply = vi.fn<WorkflowServeContext["reply"]>();
  const shared = toolContextFor({ auth, channel: interaction?.channel });
  const ask = vi
    .fn<WorkflowServeContext["ask"]>()
    .mockResolvedValue(interaction?.answer ?? { status: "unavailable" });
  const mocks = { agent, ask, reply, send };
  try {
    await runBrowser.serve(
      async () => {
        const call = queue.shift();
        if (!call) throw new ReceiveDrained();
        return call;
      },
      {
        ...shared,
        agent,
        agents: {},
        ask,
        reply,
      }
    );
    return { ...mocks, error: undefined };
  } catch (error) {
    return { ...mocks, error };
  }
}

function serveCall(
  message: string,
  abortSignal = new AbortController().signal
): WorkflowServeCall<{ message: string; handoff?: boolean }> {
  return { abortSignal, callId: `call-${message}`, input: { message } };
}

function completed(data: JsonValue): AgentMessageResult {
  return { data, reply: "", sessionEnded: false, status: "completed" };
}

async function inputHandoff(
  mode: "details" | "direct" | "external_authentication",
  sessionId = "test-session"
) {
  return completed({
    status: "awaiting_browser_input",
    message: "투숙객의 영문 이름이 필요해요.",
    images: [],
    browserInput: await issueBrowserInputHandoff(sessionId, {
      browserSessionId: "browser-1",
      liveViewUrl: "https://live.kernel.sh/browser/live/test",
      mode,
      instruction:
        mode === "details"
          ? "숙소 예약을 하려고 하는데, 아래 정보를 채팅방에 보내주시거나 ‘브라우저 열기’를 눌러 직접 입력해 주세요! 직접 입력하셨다면 ‘입력 완료’라고 알려주세요."
          : mode === "external_authentication"
            ? "인증 앱에서 로그인 요청을 승인해 주세요."
            : "로그인을 계속하려면 브라우저에서 인증을 마쳐 주세요.",
      fields: mode === "details" ? ["투숙객 영문 이름"] : [],
    }),
  });
}

describe("structured browser workflow", () => {
  const userAuth = {
    current: {
      principalId: "user-1",
      principalType: "user",
      authenticator: "authjs",
      attributes: { workspaceId: "workspace-1" },
    },
    initiator: null,
  } satisfies WorkflowServeContext["session"]["auth"];
  function openBrowser() {
    takeover.stream.mockReturnValue([
      { type: "call.started", data: { callId: "call-Book", taskId: "task-1" } },
      {
        type: "child.opened",
        data: {
          name: "browser-agent",
          owner: { taskId: "task-1" },
          sessionId: "worker-1",
        },
      },
      {
        type: "child.opened",
        data: {
          name: "browser-agent",
          owner: { taskId: "task-2" },
          sessionId: "worker-2",
        },
      },
    ]);
    takeover.list.mockResolvedValue([{ sessionId: "browser-1" }]);
    takeover.retrieve.mockResolvedValue({
      session_id: "browser-1",
      browser_live_view_url: "https://live.kernel.sh/browser/live/test",
    });
  }
  it("hands the live page over without invoking the model for a control request", async () => {
    openBrowser();
    const call = {
      ...serveCall("브라우저 줘봐"),
      input: { message: "브라우저 줘봐", handoff: true },
    };
    const { ask, reply, send, error } = await serveCalls([call], [], userAuth, {
      answer: { status: "answered", optionId: "browser-input-done" },
    });
    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(send).not.toHaveBeenCalled();
    expect(ask.mock.calls[0]?.[0].prompt).toContain("브라우저 열기");
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ status: "success" })
    );
  });
  it("offers the failed task's live page once, then verifies the user's changes in that worker", async () => {
    openBrowser();
    const blocker = completed({
      status: "failure",
      images: [],
      message: "The page did not advance.",
      userFacingBlocker:
        "예약 날짜를 선택했는데 다음 화면으로 넘어가지 않았어요.",
    });
    const { ask, error, send, reply } = await serveCalls(
      [serveCall("Book")],
      [blocker, blocker],
      userAuth,
      { answer: { status: "answered", optionId: "browser-input-done" } }
    );
    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(takeover.list).toHaveBeenLastCalledWith(
      { userId: "user-1", workspaceId: "workspace-1" },
      ["worker-1"]
    );
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0]?.[0].prompt).toContain(
      "예약 날짜를 선택했는데 다음 화면으로 넘어가지 않았어요."
    );
    expect(ask.mock.calls[0]?.[0].prompt).not.toContain(
      "The page did not advance."
    );
    expect(send.mock.calls[1]?.[0]).toContain("Read the current page first");
    expect(reply).toHaveBeenCalledWith(blocker.data);
  });
  it("reports the original blocker if that task has no live browser", async () => {
    openBrowser();
    takeover.list.mockResolvedValue([]);
    const blocker = completed({
      status: "failure",
      images: [],
      message: "Page unavailable.",
    });
    const { ask, reply, error } = await serveCalls(
      [serveCall("Book")],
      [blocker],
      userAuth
    );
    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(ask).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(blocker.data);
  });

  it.each([
    [{ status: "answered", text: "Alex Kim" } as const, '"Alex Kim"'],
    [{ status: "answered", text: "입력 완료" } as const, "reported completing"],
  ])(
    "resumes the same Telegram worker after either input path",
    async (answer, expected) => {
      const { agent, ask, error, reply, send } = await serveCalls(
        [serveCall("Prepare the booking")],
        [await inputHandoff("details"), completed(completion)],
        undefined,
        { channel: { kind: "channel:telegram", metadata: {} }, answer }
      );
      expect(error).toBeInstanceOf(ReceiveDrained);
      expect(ask).toHaveBeenCalledOnce();
      const request = ask.mock.calls[0]?.[0];
      expect(request?.allowFreeform).toBe(true);
      expect(request?.prompt).toBe(
        "숙소 예약을 하려고 하는데, 아래 정보를 채팅방에 보내주시거나 ‘브라우저 열기’를 눌러 직접 입력해 주세요! 직접 입력하셨다면 ‘입력 완료’라고 알려주세요.\n\n• 투숙객 영문 이름\n\nhttps://live.kernel.sh/browser/live/test"
      );
      expect(request?.options).toBeUndefined();
      expect(agent).toHaveBeenCalledOnce();
      expect(send.mock.calls[1]?.[0]).toEqual(
        expect.stringContaining("Read the current page first")
      );
      expect(send.mock.calls[1]?.[0]).toEqual(
        expect.stringContaining(expected)
      );
      expect(reply).toHaveBeenCalledExactlyOnceWith(completion);
    }
  );

  it.each([
    [{ status: "answered", text: "인증했어" } as const, "reported approval"],
    [
      { status: "answered", optionId: "browser-app-approval-done" } as const,
      "Verify the actual authentication state",
    ],
    [
      {
        status: "answered",
        text: "앱에서 인증 요청을 받지 못했어요.",
      } as const,
      "They have not confirmed approval",
    ],
    [
      { status: "answered", text: "앱에서 인증을 완료하지 못했어요." } as const,
      "They have not confirmed approval",
    ],
  ])(
    "resumes the existing worker for an external approval report",
    async (answer, expected) => {
      const { ask, send, reply } = await serveCalls(
        [serveCall("Sign in")],
        [await inputHandoff("external_authentication"), completed(completion)],
        undefined,
        { channel: { kind: "channel:telegram", metadata: {} }, answer }
      );
      expect(ask.mock.calls[0]?.[0]).toMatchObject({
        allowFreeform: true,
        options: [
          { id: "browser-app-approval-done", label: "인증 완료" },
          { id: "browser-input-cancel" },
        ],
      });
      expect(ask.mock.calls[0]?.[0].prompt).toContain(
        "인증 앱에서 로그인 요청을 승인해 주세요.\n\n승인하셨으면 이 채팅에"
      );
      expect(send.mock.calls[1]?.[0]).toContain(expected);
      expect(reply).toHaveBeenCalledWith(completion);
    }
  );

  it("keeps direct authentication input out of chat and resumes after confirmation", async () => {
    const { ask, reply, send } = await serveCalls(
      [serveCall("Sign in")],
      [await inputHandoff("direct"), completed(completion)],
      undefined,
      { answer: { status: "answered", optionId: "browser-input-done" } }
    );
    expect(ask.mock.calls[0]?.[0]).toMatchObject({
      allowFreeform: false,
      options: [{ id: "browser-input-done" }, { id: "browser-input-cancel" }],
    });
    expect(send.mock.calls[1]?.[0]).toEqual(
      expect.stringContaining("reported completing")
    );
    expect(reply).toHaveBeenCalledExactlyOnceWith(completion);
  });

  it("restores a signed empty field list dropped by a worker and still delivers the handoff", async () => {
    const issued = await issueBrowserInputHandoff("test-session", {
      browserSessionId: "browser-1",
      liveViewUrl: "https://live.kernel.sh/browser/live/test",
      mode: "direct",
      instruction: "확인 화면을 열어 주세요.",
      fields: [],
    });
    const { fields: _omitted, ...relayed } = issued;
    const { ask, reply } = await serveCalls(
      [serveCall("Continue")],
      [
        completed({
          status: "awaiting_browser_input",
          images: [],
          message: issued.instruction,
          browserInput: relayed,
        }),
        completed(completion),
      ],
      undefined,
      { answer: { status: "answered", optionId: "browser-input-done" } }
    );
    expect(ask.mock.calls[0]?.[0].prompt).toBe(
      issued.instruction + "\n\n" + issued.liveViewUrl
    );
    expect(reply).toHaveBeenCalledWith(completion);
  });

  it.each(["바꿀게요", "다음에", "manual", "changed"] as const)(
    "resumes a decision only after the requested action (%s)",
    async (how) => {
      const labels = ["다음에", "바꿀게요"];
      const handoff = await issueBrowserInputHandoff("test-session", {
        mode: "decision",
        browserSessionId: "test-browser",
        liveViewUrl: "https://live.kernel.sh/browser/live/test",
        instruction: "제가 쓰는 컴퓨터는 미국 뉴욕에서 접속해요.",
        decision: { id: "480b1c0a-64db-4719-950e-89813c2efadc", labels },
        fields: [],
      });
      vi.mocked(applyChatDecision)
        .mockReset()
        .mockResolvedValue(how === "changed" ? "changed" : "dispatched");
      const { ask, send, reply } = await serveCalls(
        [serveCall("Continue")],
        [
          completed({
            status: "awaiting_browser_input",
            images: [],
            message: handoff.instruction,
            browserInput: handoff,
          }),
          completed(completion),
        ],
        undefined,
        {
          channel: { kind: "channel:telegram", metadata: {} },
          answer:
            how === "manual"
              ? {
                  status: "answered",
                  optionId:
                    "browser-decision-done-480b1c0a-64db-4719-950e-89813c2efadc",
                }
              : {
                  status: "answered",
                  text: how === "changed" ? "바꿀게요" : how,
                },
        }
      );
      expect(ask.mock.calls[0]?.[0].prompt).toContain(
        "‘다음에’ 또는 ‘바꿀게요’"
      );
      expect(ask.mock.calls[0]?.[0].allowFreeform).toBe(true);
      expect(vi.mocked(applyChatDecision).mock.calls.map((c) => c[2])).toEqual(
        how === "manual" ? [] : [how === "changed" ? "바꿀게요" : how]
      );
      expect(send).toHaveBeenCalledTimes(how === "changed" ? 1 : 2);
      expect(reply.mock.calls[0]?.[0]).toMatchObject({
        status: how === "changed" ? "failure" : "success",
      });
    }
  );

  it("does not present a handoff issued to a different conversation", async () => {
    const { ask, reply, send } = await serveCalls(
      [serveCall("Prepare the booking")],
      [await inputHandoff("details", "another-chat")]
    );
    expect(ask).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "failure" })
    );
  });

  it("does not resume after the user cancels", async () => {
    const { reply, send } = await serveCalls(
      [serveCall("Prepare the booking")],
      [await inputHandoff("details")],
      undefined,
      { answer: { status: "answered", optionId: "browser-input-cancel" } }
    );
    expect(send).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "failure" })
    );
  });

  it("relays a verified live login handoff to the coordinator", async () => {
    const handoff = {
      images: [],
      status: "awaiting_login",
      message: "Ready for the user.",
      loginHandoff: {
        browserSessionId: "browser-1",
        liveViewUrl: "https://live.kernel.sh/browser/live/test",
      },
    };
    const { error, reply } = await serveCalls(
      [serveCall("Open the sign-in page for the user")],
      [completed(handoff)]
    );

    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(reply).toHaveBeenCalledExactlyOnceWith(handoff);
  });

  it("blocks browser delegation during scheduled report delivery", async () => {
    const { agent, error, reply, send } = await serveCalls(
      [serveCall("Inspect the heading")],
      [],
      {
        current: {
          attributes: {},
          authenticator: "scheduled-result",
          principalId: "test-user",
          principalType: "user",
        },
        initiator: null,
      }
    );

    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(agent).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledExactlyOnceWith({
      images: [],
      message: "Browser work is unavailable in scheduled report delivery.",
      status: "failure",
    });
  });

  it("supplies the completion schema on initial and continued calls to one worker", async () => {
    const { agent, error, reply, send } = await serveCalls(
      [serveCall("Inspect the heading"), serveCall("Inspect the footer")],
      [completed(completion), completed(completion)]
    );

    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(agent).toHaveBeenCalledExactlyOnceWith("browser-agent");
    expect(send).toHaveBeenCalledTimes(2);
    for (const [index, message] of [
      "Inspect the heading",
      "Inspect the footer",
    ].entries()) {
      expect(send.mock.calls[index]).toMatchObject([message, { outputSchema }]);
    }
    expect(reply.mock.calls).toEqual([[completion], [completion]]);
  });

  it("rejects malformed completion instead of reporting success", async () => {
    const { error, reply } = await serveCalls(
      [serveCall("Inspect the heading")],
      [completed({ status: "success", message: "Done" })]
    );

    expect(error).not.toBeInstanceOf(ReceiveDrained);
    expect(String(error)).toMatch(/images/u);
    expect(reply).not.toHaveBeenCalled();
  });

  it("recovers a missing completion in the same worker with only the reply tool", async () => {
    const call = serveCall("Inspect the sign-in page");
    const blocker = {
      status: "failure",
      message: "Needs vault setup: login. The form requires a phone number.",
      images: [],
    };
    const { agent, error, reply, send } = await serveCalls(
      [call],
      [missingCompletion, completed(blocker)]
    );

    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(agent).toHaveBeenCalledExactlyOnceWith("browser-agent");
    expect(send).toHaveBeenCalledTimes(2);
    const [message, options] = send.mock.calls[1] ?? [];
    expect(message).toContain("Use only the evidence already collected");
    expect(message).toContain("eve__reply");
    expect(options).toMatchObject({
      outputSchema: {
        ...outputSchema,
        description:
          "Submit the browser outcome from the evidence already collected.",
      },
      signal: call.abortSignal,
    });
    expect(reply).toHaveBeenCalledExactlyOnceWith(blocker);
  });

  it.each([
    ["the recovery also lacks a completion", missingCompletion, 2],
    [
      "the worker session has ended",
      { ...missingCompletion, sessionEnded: true },
      1,
    ],
  ])(
    "reports a structured failure when %s",
    async (_reason, failure, attempts) => {
      const { error, reply, send } = await serveCalls(
        [serveCall("Inspect the heading")],
        [failure, missingCompletion]
      );

      expect(error).toBeInstanceOf(ReceiveDrained);
      expect(send).toHaveBeenCalledTimes(attempts);
      expect(reply).toHaveBeenCalledExactlyOnceWith({
        images: [],
        message: `Browser worker failed: ${missingCompletion.error.message}`,
        status: "failure",
      });
    }
  );

  it("reports a failed worker turn as a structured failure", async () => {
    const { error, reply, send } = await serveCalls(
      [serveCall("Inspect the heading")],
      [
        {
          data: undefined,
          error: { message: "Kernel unavailable" },
          reply: "",
          sessionEnded: false,
          status: "failed",
        },
      ]
    );

    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(send).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledExactlyOnceWith({
      images: [],
      message: "Browser worker failed: Kernel unavailable",
      status: "failure",
    });
  });

  it("keeps the worker available after a cancelled stretch", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const { error, reply, send } = await serveCalls(
      [
        serveCall("Inspect the heading", cancelled.signal),
        serveCall("Inspect the footer"),
      ],
      [completed(completion)]
    );

    expect(error).toBeInstanceOf(ReceiveDrained);
    expect(send).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledExactlyOnceWith(completion);
  });
});

it("does not bind an unaddressed answer when two browser decisions were open at answer time", async () => {
  const meta = {
    at: new Date().toISOString(),
    position: { line: 0, index: 0 },
  };
  const opened = (id: string) =>
    ({
      type: "interaction.opened",
      data: {
        interactionId: id,
        subject: { taskId: "browser-task" },
        origin: {
          sessionId: "child",
          interactionId: id,
          call: { callId: "call", name: "run_browser" },
        },
        request: {
          kind: "question",
          title: "브라우저 입력",
          prompt: "Choose",
          options: [browserDecisionDone(id)],
        },
      },
      meta,
    }) as const;
  const reader = {
    id: "root",
    async *stream() {
      yield opened("first");
      yield opened("second");
      yield {
        type: "interaction.settled",
        data: { interactionId: "first", outcome: "accepted" },
        meta,
      } as const;
    },
  };
  await expect(
    browserDecisionQuestion(reader, "first", new AbortController().signal)
  ).resolves.toEqual({ interactionId: "first", open: false, unique: false });
  await expect(
    browserDecisionQuestion(reader, "second", new AbortController().signal)
  ).resolves.toEqual({ interactionId: "second", open: true, unique: true });
});
