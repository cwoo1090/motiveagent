import { sentMessages } from "@shared/chat/deliveries";
import type { SessionEvent, SessionStreamEvent } from "eve/client";
import {
  type CallOutcome,
  emptySessionView,
  foldEvents,
  type JsonValue,
} from "eve/events";
import { describe, expect, it } from "vitest";
import { imessageTimestamps, messageTimestamps } from "./message-events";

it("attaches an early or late comparison receipt only to the owning final answer on web and Telegram", () => {
  const imageId = "12345678-1234-4567-8123-123456789abc";
  const ready = toolResult("prepare_comparison_image", {
    comparisonImageId: imageId,
  });
  const answer = toolResult("send_message", {
    kind: "message",
    purpose: "final",
    text: "나루는 15%예요.",
  });
  for (const facts of [
    [...ready, ...answer],
    [...answer, ...ready],
  ]) {
    const result = sentMessages(viewOf([...inputTurn(), ...facts])).get(
      "turn-1:assistant"
    );
    expect(result).toHaveLength(1);
    expect(result?.[0]).toMatchObject({
      purpose: "final",
      comparisonImageId: imageId,
      parts: [{ type: "text", text: "나루는 15%예요." }],
    });
  }
  const bodyAndSources = toolResult("send_message", {
    kind: "message",
    purpose: "final",
    bubbles: ["나루가 3%p 높아요.", "https://example.org/report"],
  });
  const split =
    sentMessages(viewOf([...inputTurn(), ...ready, ...bodyAndSources])).get(
      "turn-1:assistant"
    ) ?? [];
  expect(split).toHaveLength(2);
  expect(split.map((b) => b.comparisonImageId)).toEqual([undefined, imageId]);
  expect(
    sentMessages(viewOf([...inputTurn(), ...ready])).get("turn-1:assistant") ??
      []
  ).toHaveLength(0);
  expect(
    sentMessages(
      viewOf([...inputTurn("channel:telegram"), ...ready, ...answer])
    ).get("turn-1:assistant")?.[0]?.comparisonImageId
  ).toBe(imageId);
});

describe("iMessage event projection", () => {
  it.each(["channel:eve", "channel:telegram"])(
    "preserves explicitly single messages on %s",
    (channel) => {
      const text = "결과가 나왔어요. 다음 분기도 볼까요?";
      const sent = toolResult(
        "send_message",
        { kind: "message", purpose: "final", text },
        undefined,
        "completed",
        "answer",
        { singleMessage: true, text }
      );
      const messages = sentMessages(
        viewOf([...inputTurn(channel), ...sent])
      ).get("turn-1:assistant");
      expect(messages).toMatchObject([{ parts: [{ type: "text", text }] }]);
    }
  );

  it("does not restore an unverified chart from a legacy Telegram reply", () => {
    const chartId = "542e1f77-4dda-4b8b-8470-5f13100d4765";
    const sent = toolResult(
      "send_message",
      { kind: "message", purpose: "final", text: "원래 답변", chartId },
      undefined,
      "completed",
      "answer",
      { text: "원래 답변", chartId }
    );
    const messages = sentMessages(
      viewOf([...inputTurn("channel:telegram"), ...sent])
    ).get("turn-1:assistant");
    expect(messages?.[0]?.parts).toMatchObject([
      { type: "text", text: "원래 답변" },
    ]);
    expect(messages?.[0]?.chart).toBeUndefined();
  });

  it("projects the same immediate progress and ordered answer for web and Telegram", () => {
    const progress = toolResult("send_message", {
      kind: "message",
      purpose: "progress",
      text: "공시를 확인하고 있어요.",
    });
    const final = toolResult(
      "send_message",
      {
        kind: "message",
        purpose: "final",
        bubbles: [
          "매출이 늘었어요.",
          "해외 매출이 성장을 이끌었어요.",
          "영업이익도 볼까요?",
        ],
      },
      "2026-09-01T12:00:04.000Z",
      "completed",
      "final"
    );
    const visible = (channel: string, events: SessionStreamEvent[]) =>
      sentMessages(viewOf([...inputTurn(channel), ...events]), "turn-1").get(
        "turn-1:assistant"
      );
    for (const events of [progress, [...progress, ...final]]) {
      expect(visible("channel:telegram", events)).toEqual(
        visible("channel:eve", events)
      );
    }
    expect(
      visible("channel:telegram", progress)?.map((message) => message.purpose)
    ).toEqual(["progress"]);
    expect(
      visible("channel:telegram", [...progress, ...final])?.map(
        (message) => message.purpose
      )
    ).toEqual(["progress", "final", "final", "final"]);
    expect(
      sentMessages(viewOf([...inputTurn(), ...progress]), "turn-2").size
    ).toBe(0);
  });

  it.each(["channel:eve", "channel:telegram"])(
    "projects one notice for an accepted worker correction on %s",
    (channel) => {
      const events = inputTurn(channel);
      const at = "2026-09-01T12:00:01.000Z";
      const turnId = "turn-1";
      const deliveryId = "correction";
      const ack = "네, 출고일도 함께 확인해 볼게요.";
      events.push(
        ...toolResult("send_message", {
          kind: "message",
          purpose: "progress",
          text: "주문 내역을 확인할게요.",
        }),
        streamed(
          {
            type: "delivery.admitted",
            data: { deliveryId, source: { channel } },
          },
          at
        ),
        streamed(
          {
            type: "delivery.consumed",
            data: {
              turnId,
              deliveryId,
              parts: [{ kind: "text", text: "출고일도 알려줘." }],
            },
          },
          at
        ),
        ...toolResult("update-chat-task", {
          status: "running",
          acknowledgement: ack,
        }),
        ...toolResult(
          "update-chat-task",
          { status: "running", acknowledgement: ack },
          at,
          "completed",
          "retry"
        ),
        streamed(
          {
            type: "turn.settled",
            data: { turnId, outcome: "completed", reply: [] },
          },
          at
        )
      );
      expect(
        sentMessages(viewOf(events)).get(`${turnId}:assistant`)
      ).toMatchObject([
        {
          purpose: "progress",
          originMessageId: "input-1:user",
          parts: [{ text: "주문 내역을 확인할게요." }],
        },
        {
          purpose: "progress",
          originMessageId: `${deliveryId}:user`,
          parts: [{ text: ack }],
        },
      ]);
    }
  );

  it.each(["channel:eve", "channel:telegram"])(
    "preserves both replies around an input consumed in the same turn on %s",
    (channel) => {
      const events = inputTurn(channel);
      const first = toolResult(
        "send_message",
        { kind: "message", purpose: "final", text: "첫 번째 답변이에요." },
        undefined,
        "completed",
        "first-final"
      );
      const turnId = "turn-1";
      const deliveryId = "input-2";
      const at = "2026-09-01T12:00:01.000Z";
      const followUp = [
        streamed(
          {
            type: "delivery.admitted",
            data: { deliveryId, source: { channel } },
          },
          at
        ),
        streamed(
          {
            type: "delivery.consumed",
            data: {
              turnId,
              deliveryId,
              parts: [{ kind: "text", text: "다른 질문이에요." }],
            },
          },
          at
        ),
      ];
      const final = (callId: string, text: string) =>
        toolResult(
          "send_message",
          { kind: "message", purpose: "final", text },
          at,
          "completed",
          callId
        );
      const before = sentMessages(viewOf([...events, ...first])).get(
        `${turnId}:assistant`
      );
      const after = sentMessages(
        viewOf([
          ...events,
          ...first,
          ...followUp,
          ...final("second-final", "두 번째 답변이에요."),
          ...final("second-duplicate", "같은 입력에 대한 중복 답변."),
        ])
      ).get(`${turnId}:assistant`);
      expect(after?.[0]?.id).toEqual(before?.[0]?.id);
      expect(after?.map((item) => item.parts)).toEqual([
        [{ state: "done", text: "첫 번째 답변이에요.", type: "text" }],
        [{ state: "done", text: "두 번째 답변이에요.", type: "text" }],
      ]);
    }
  );

  it("displays the contact introduction and download attachment in browser chat", () => {
    const events = [
      ...toolResult("share_contact", {
        kind: "message",
        text: "Save my contact.",
        attachments: [
          {
            kind: "file",
            mimeType: "text/vcard",
            name: "OpenInstinct.vcf",
            url: "https://example.com/contacts/openinstinct.vcf?signed=true",
          },
        ],
      }),
    ];
    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      expect.objectContaining({
        parts: [
          expect.objectContaining({ type: "text", text: "Save my contact." }),
          expect.objectContaining({
            type: "file",
            filename: "OpenInstinct.vcf",
            mediaType: "text/vcard",
            url: "https://example.com/contacts/openinstinct.vcf?signed=true",
          }),
        ],
      }),
    ]);
    expect(sentMessages(viewOf(toolResult("share_contact", null))).size).toBe(
      0
    );
  });
  it("projects only successful send_message results", () => {
    const events = [
      ...completedMessage(
        "Internal terminal output",
        "2026-09-01T12:00:00.000Z"
      ),
      ...toolResult("web_search", { answer: "Internal search result" }),
      ...toolResult(
        "send_message",
        {
          attachments: [
            {
              kind: "image",
              name: "result.png",
              url: "https://example.com/result.png",
            },
          ],
          kind: "message",
          text: "Here is the user-visible result.",
        },
        "2026-09-01T12:00:02.000Z"
      ),
    ];

    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      {
        id: "turn-1:assistant:call-send_message",
        parts: [
          {
            state: "done",
            text: "Here is the user-visible result.",
            type: "text",
          },
          {
            filename: "result.png",
            mediaType: "image/*",
            type: "file",
            url: "https://example.com/result.png",
          },
        ],
        timestamp: "2026-09-01T12:00:02.000Z",
      },
    ]);
    expect(messageTimestamps(events).get("turn-1:assistant")).toBe(
      "2026-09-01T12:00:00.000Z"
    );
    expect(imessageTimestamps(events).has("turn-1:assistant")).toBe(false);
  });

  it("projects a compact reaction for the Eve chat", () => {
    const events = [
      ...toolResult("react_to_message", { operation: "add", type: "heart" }),
    ];

    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      expect.objectContaining({
        id: "turn-1:assistant:call-react_to_message",
        parts: [expect.objectContaining({ text: "❤️" })],
      }),
    ]);
    expect(imessageTimestamps(events).has("turn-1:assistant")).toBe(false);
  });

  it("does not project a removed reaction as a new message", () => {
    const events = [
      ...toolResult("react_to_message", { operation: "remove", type: "heart" }),
    ];

    expect(sentMessages(viewOf(events)).has("turn-1:assistant")).toBe(false);
  });

  it("projects a native link-preview send as its URL", () => {
    const events = [
      ...toolResult(
        "send_message",
        { kind: "link", url: "https://example.com/article" },
        "2026-09-01T12:00:01.000Z"
      ),
    ];

    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      {
        id: "turn-1:assistant:call-send_message",
        parts: [
          {
            state: "done",
            text: "https://example.com/article",
            type: "text",
          },
        ],
        timestamp: "2026-09-01T12:00:01.000Z",
      },
    ]);
  });

  it("projects each key source as a plain URL in its own message", () => {
    const urls = ["https://example.com/article", "https://example.com/filing"];
    const body = "The company filed its quarterly results.";
    const followUp = "Compare it with last quarter?";
    const events = [
      ...toolResult("send_message", {
        kind: "message",
        purpose: "final",
        keySources: urls,
        bubbles: [body, ...urls, followUp],
      }),
    ];
    const messages = sentMessages(viewOf(events)).get("turn-1:assistant");
    expect(
      messages?.map(({ parts, keySources }) => ({
        text: parts[0]?.type === "text" ? parts[0].text : null,
        keySources,
      }))
    ).toEqual([
      { text: body, keySources: undefined },
      ...urls.map((url) => ({ text: url, keySources: [url] })),
      { text: followUp, keySources: undefined },
    ]);
  });

  it("keeps plain-text line breaks visible in the chat view", () => {
    const events = [
      ...toolResult(
        "send_message",
        { kind: "message", text: "line one\nline two" },
        "2026-09-01T12:00:01.000Z",
        "completed",
        "call-lines"
      ),
    ];

    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      expect.objectContaining({
        parts: [expect.objectContaining({ text: "line one  \nline two" })],
      }),
    ]);
  });

  it("treats reply association as transport metadata in the Eve chat", () => {
    const events = [
      ...toolResult("send_message", {
        kind: "message",
        replyTo: { kind: "current" },
        text: "This is still a normal Eve message.",
      }),
    ];

    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      expect.objectContaining({
        parts: [
          expect.objectContaining({
            text: "This is still a normal Eve message.",
          }),
        ],
      }),
    ]);
  });

  it("keeps consecutive sends in the same turn as separate messages", () => {
    const events = [
      ...toolResult(
        "send_message",
        { kind: "message", text: "The useful result." },
        "2026-09-01T12:00:01.000Z",
        "completed",
        "call-result"
      ),
      ...toolResult(
        "send_message",
        { kind: "message", text: "Want me to book it?" },
        "2026-09-01T12:00:02.000Z",
        "completed",
        "call-question"
      ),
    ];

    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      expect.objectContaining({
        id: "turn-1:assistant:call-result",
        parts: [expect.objectContaining({ text: "The useful result." })],
      }),
      expect.objectContaining({
        id: "turn-1:assistant:call-question",
        parts: [expect.objectContaining({ text: "Want me to book it?" })],
      }),
    ]);
  });

  it("keeps research without an acknowledgement out of the transcript", () => {
    const running = [
      ...inputTurn(),
      ...toolResult("web_search", {}).slice(0, 2),
      streamed(
        {
          type: "call.started",
          data: { callId: "call-web_search" },
          scope: { runId: "run-call-web_search", turnId: "turn-1" },
        },
        "2026-09-01T12:00:01.000Z"
      ),
    ];
    expect(sentMessages(viewOf(running)).has("turn-1:assistant")).toBe(false);
  });

  it("does not fabricate a failed reply when a separate task was accepted", () => {
    const events = [
      ...inputTurn(),
      ...toolResult("start-chat-task", { taskId: "task-1", status: "running" }),
      ...settledReply("DELIVERY_COMPLETE"),
    ];
    expect(sentMessages(viewOf(events)).has("turn-1:assistant")).toBe(false);
  });

  it.each([false, true])(
    "shows one group acknowledgement while running and after replay (immediate answer: %s)",
    (hasImmediateAnswer) => {
      const immediate = hasImmediateAnswer
        ? toolResult(
            "send-immediate-answer",
            {},
            undefined,
            "completed",
            "quick",
            { text: "25%" }
          )
        : [];
      const handoff = toolResult(
        "start-chat-tasks",
        {
          tasks: [
            { taskId: "first", title: "AMD", status: "completed" },
            { taskId: "second", title: "Samsung", status: "running" },
          ],
        },
        undefined,
        "completed",
        "group",
        groupHandoff
      );
      const expected = [
        ...(hasImmediateAnswer
          ? [{ purpose: "immediate", parts: [{ text: "25%" }] }]
          : []),
        {
          purpose: "progress",
          parts: [{ text: groupHandoff.acknowledgement }],
        },
      ];
      const request = [...inputTurn(), ...immediate];
      expect(
        sentMessages(viewOf([...request, ...handoff.slice(0, 2)])).get(
          "turn-1:assistant"
        )
      ).toMatchObject(expected);
      expect(
        sentMessages(
          viewOf([...request, ...handoff, ...settledReply("DELIVERY_COMPLETE")])
        ).get("turn-1:assistant")
      ).toMatchObject(expected);
    }
  );

  it("reports unregistered group members and clears that fallback on successful retry", () => {
    const first = { taskId: "first", title: "AMD", status: "running" };
    const second = { taskId: null, title: "Samsung", status: "failed" };
    const group = (members: JsonValue[], callId: string) =>
      toolResult(
        "start-chat-tasks",
        { tasks: members },
        undefined,
        "completed",
        callId,
        groupHandoff
      );
    const partial = [...inputTurn(), ...group([first, second], "partial")];
    const terminal = settledReply("DELIVERY_COMPLETE");
    expect(
      sentMessages(viewOf([...partial, ...terminal])).get("turn-1:assistant")
    ).toMatchObject([
      { purpose: "progress", parts: [{ text: groupHandoff.acknowledgement }] },
      {
        purpose: "final",
        parts: [{ text: "Samsung 작업을 시작하지 못했어요." }],
      },
    ]);
    expect(
      sentMessages(
        viewOf([
          ...partial,
          ...group([first, { ...second, taskId: "registered" }], "retry"),
          ...terminal,
        ])
      ).get("turn-1:assistant")
    ).toMatchObject([
      { purpose: "progress", parts: [{ text: groupHandoff.acknowledgement }] },
    ]);
  });

  it("shows a task's natural acknowledgement as soon as the model requests it", () => {
    const at = "2026-09-01T12:00:01.000Z";
    const scope = { runId: "run-call-start-chat-task", turnId: "turn-1" };
    const events = [
      ...inputTurn(),
      ...toolResult("start-chat-task", {}).slice(0, 1),
      streamed(
        {
          data: {
            callId: "call-start-chat-task",
            capability: { kind: "tool", name: "start-chat-task" },
            input: {
              title: "브로드컴 실적",
              acknowledgement: "브로드컴 최근 실적부터 확인할게요.",
            },
            owner: { runId: scope.runId },
          },
          scope,
          type: "call.requested",
        },
        at
      ),
    ];

    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      expect.objectContaining({
        purpose: "progress",
        parts: [
          {
            state: "done",
            text: "브로드컴 최근 실적부터 확인할게요.",
            type: "text",
          },
        ],
      }),
    ]);
  });

  const mixedHandoff = {
    title: "알파벳 성장률 비교",
    immediateAnswer: "수익률은 **25%**예요.",
    assignment: "알파벳 매출 성장률을 비교해 주세요.",
    acknowledgement: "알파벳 매출 성장률도 확인해 볼게요.",
  };

  it("only shows a validated immediate call from the user's WebChat turn", () => {
    const at = "2026-09-01T12:00:01.000Z";
    const name = "send-immediate-answer";
    const callId = "instant";
    const text = mixedHandoff.immediateAnswer;
    const scope = { runId: `run-${callId}`, turnId: "turn-1" };
    const preview = streamed(
      {
        type: "call.input",
        data: { callId, kind: "tool", name, delta: JSON.stringify({ text }) },
        scope,
      },
      at
    );
    const immediate = toolResult(name, { text }, at, "completed", callId, {
      text,
    });
    const expected = [
      {
        id: "turn-1:assistant:immediate",
        parts: [{ type: "text", state: "done", text }],
        purpose: "immediate",
        timestamp: at,
      },
    ];
    const request = inputTurn();
    expect(
      sentMessages(viewOf([...request, ...immediate.slice(0, 1), preview])).size
    ).toBe(0);
    expect(
      sentMessages(viewOf([...request, ...immediate.slice(0, 2)])).get(
        "turn-1:assistant"
      )
    ).toEqual(expected);
    expect(
      sentMessages(viewOf([...request, ...immediate])).get("turn-1:assistant")
    ).toEqual(expected);
    expect(
      sentMessages(viewOf([...inputTurn("channel:linq"), ...immediate])).size
    ).toBe(0);
    const invalid = toolResult(name, { text }, at, "completed", "malformed", {
      text,
      privateNotes: "internal",
    });
    expect(sentMessages(viewOf([...request, ...invalid])).size).toBe(0);
    const rejected = toolResult(name, null, at, "rejected", "rejected", {
      text: "Rejected answer.",
    });
    expect(sentMessages(viewOf([...request, ...rejected])).size).toBe(0);
    expect(
      sentMessages(viewOf([...request, ...rejected, ...immediate])).get(
        "turn-1:assistant"
      )
    ).toEqual(expected);
  });

  it("keeps the first direct answer through handoff failures, retries, duplicate sends and replay", () => {
    const at = "2026-09-01T12:00:01.000Z";
    const later = "2026-09-01T12:00:02.000Z";
    const { immediateAnswer: text, acknowledgement, assignment } = mixedHandoff;
    const immediate = toolResult(
      "send-immediate-answer",
      { text },
      at,
      "completed",
      "instant",
      { text }
    );
    const retry = toolResult(
      "send-immediate-answer",
      { text },
      later,
      "completed",
      "duplicate",
      { text }
    );
    const duplicate = toolResult("send_message", {
      kind: "message",
      purpose: "final",
      text,
    });
    const failed = toolResult(
      "start-chat-task",
      null,
      later,
      "failed",
      "rejected",
      { acknowledgement: "Rejected notice.", assignment }
    );
    const accepted = toolResult(
      "start-chat-task",
      { taskId: "research", status: "running" },
      later,
      "completed",
      "accepted",
      { acknowledgement, assignment }
    );
    const running = [
      ...inputTurn(),
      ...immediate,
      ...duplicate,
      ...retry,
      ...failed,
    ];
    const messages = (events: SessionStreamEvent[]) =>
      sentMessages(viewOf(events)).get("turn-1:assistant");
    const visibleAnswer = {
      purpose: "immediate",
      timestamp: at,
      parts: [{ text }],
    };
    expect(messages(running)).toMatchObject([visibleAnswer]);
    expect(
      messages([...running, ...settledReply("연구 요청을 시작하지 못했어요.")])
    ).toMatchObject([
      visibleAnswer,
      { purpose: "final", parts: [{ text: "연구 요청을 시작하지 못했어요." }] },
    ]);
    const expected = [
      visibleAnswer,
      {
        purpose: "progress",
        timestamp: later,
        parts: [{ text: acknowledgement }],
      },
    ];
    expect(messages([...running, ...accepted.slice(0, 2)])).toMatchObject(
      expected
    );
    expect(
      messages([...running, ...accepted, ...settledReply("DELIVERY_COMPLETE")])
    ).toMatchObject(expected);
  });

  it("delivers a mixed task's answer and acknowledgement on request and replays them once", () => {
    const at = "2026-09-01T12:00:02.000Z";
    const handoff = toolResult(
      "start-chat-task",
      { taskId: "task-1" },
      at,
      "completed",
      "handoff",
      mixedHandoff
    );
    const earlier = [
      ...inputTurn(),
      ...toolResult("web_search", {}),
      ...toolResult("send_message", {
        kind: "message",
        purpose: "progress",
        text: "확인할게요.",
      }),
    ];
    const expected = [
      {
        id: "turn-1:assistant:immediate",
        purpose: "immediate",
        timestamp: at,
        parts: [
          { state: "done", type: "text", text: mixedHandoff.immediateAnswer },
        ],
      },
      {
        id: "turn-1:assistant:progress",
        purpose: "progress",
        timestamp: at,
        parts: [
          { state: "done", type: "text", text: mixedHandoff.acknowledgement },
        ],
      },
    ];
    const running = [...earlier, ...handoff.slice(0, 2)];
    expect(sentMessages(viewOf(running)).get("turn-1:assistant")).toEqual(
      expected
    );
    const complete = [
      ...earlier,
      ...handoff,
      ...settledReply("DELIVERY_COMPLETE"),
    ];
    expect(sentMessages(viewOf(complete)).get("turn-1:assistant")).toEqual(
      expected
    );
    expect(
      sentMessages(viewOf([...inputTurn("channel:linq"), ...handoff])).size
    ).toBe(0);
  });

  it("requires valid mixed input before showing the handoff and keeps one pair on retry", () => {
    const at = "2026-09-01T12:00:01.000Z";
    const invalid = toolResult(
      "start-chat-task",
      null,
      at,
      "failed",
      "invalid",
      { ...mixedHandoff, assignment: "" }
    );
    const events = [...inputTurn(), ...invalid];
    expect(sentMessages(viewOf(events)).has("turn-1:assistant")).toBe(false);
    const retry = toolResult(
      "start-chat-task",
      null,
      at,
      "failed",
      "retry",
      mixedHandoff
    );
    const acknowledgement = "알파벳의 두 분기를 비교할게요.";
    const accepted = toolResult(
      "start-chat-task",
      { taskId: "task-1", status: "running" },
      at,
      "completed",
      "accepted",
      { ...mixedHandoff, acknowledgement }
    );
    expect(
      sentMessages(
        viewOf([
          ...events,
          ...retry,
          ...accepted,
          ...settledReply("DELIVERY_COMPLETE"),
        ])
      ).get("turn-1:assistant")
    ).toMatchObject([
      { purpose: "immediate", parts: [{ text: mixedHandoff.immediateAnswer }] },
      { purpose: "progress", parts: [{ text: acknowledgement }] },
    ]);
  });

  it.each(["조사를 시작하지 못했어요.", "DELIVERY_COMPLETE"])(
    "keeps the final reply or error fallback after a failed mixed handoff (%s)",
    (reply) => {
      const failed = toolResult(
        "start-chat-task",
        null,
        "2026-09-01T12:00:01.000Z",
        "failed",
        "failed-handoff",
        mixedHandoff
      );
      const messages = sentMessages(
        viewOf([...inputTurn(), ...failed, ...settledReply(reply)])
      ).get("turn-1:assistant");
      expect(messages?.map(({ purpose }) => purpose)).toEqual([
        "immediate",
        "final",
      ]);
      expect(messages?.at(-1)?.parts).toEqual([
        expect.objectContaining({
          text:
            reply === "DELIVERY_COMPLETE"
              ? "답변을 보내지 못했어요. 다시 시도해 주세요."
              : reply,
        }),
      ]);
    }
  );

  it("keeps one copy of a quick answer also sent explicitly and preserves a distinct final", () => {
    const earlier = toolResult("send_message", {
      kind: "message",
      purpose: "final",
      text: mixedHandoff.immediateAnswer,
    });
    const failed = toolResult(
      "start-chat-task",
      null,
      "2026-09-01T12:00:02.000Z",
      "failed",
      "failed-handoff",
      mixedHandoff
    );
    const finalText = "조사를 시작하지 못했어요.";
    const final = toolResult(
      "send_message",
      { kind: "message", purpose: "final", text: finalText },
      "2026-09-01T12:00:03.000Z",
      "completed",
      "failure"
    );
    const messages = sentMessages(
      viewOf([
        ...inputTurn(),
        ...earlier,
        ...failed,
        ...final,
        ...settledReply("DELIVERY_COMPLETE"),
      ])
    ).get("turn-1:assistant");
    expect(messages).toMatchObject([
      { purpose: "immediate", parts: [{ text: mixedHandoff.immediateAnswer }] },
      { purpose: "final", parts: [{ text: finalText }] },
    ]);
  });

  it.each(["cancelled", "failed"])(
    "keeps the instant answer when a retry returns an existing %s task whose result is rendered separately",
    (status) => {
      const receipt = toolResult(
        "start-chat-task",
        { taskId: "task-1", status },
        "2026-09-01T12:00:01.000Z",
        "completed",
        "retry",
        mixedHandoff
      );
      const messages = sentMessages(
        viewOf([
          ...inputTurn(),
          ...receipt,
          ...settledReply("DELIVERY_COMPLETE"),
        ])
      ).get("turn-1:assistant");
      expect(messages?.map(({ purpose }) => purpose)).toEqual(["immediate"]);
    }
  );

  it.each([false, true])(
    "preserves a chart when the final send repeats the instant answer (follow-up: %s)",
    (followUp) => {
      const chartId = "d0d94229-7fbb-476c-a1cf-3047dab7704b";
      const text = "현재 가격을 확인했어요.";
      const events = [
        ...inputTurn(),
        ...toolResult(
          "send-immediate-answer",
          { text },
          undefined,
          "completed",
          "immediate",
          { text }
        ),
        ...toolResult("send_message", {
          kind: "message",
          purpose: "final",
          chartId,
          ...(followUp ? { bubbles: [text, "비교할까요?"] } : { text }),
        }),
        ...toolResult(
          "send_message",
          {
            kind: "message",
            purpose: "final",
            chartId,
            bubbles: [text, "다시 확인할까요?"],
          },
          undefined,
          "completed",
          "retry"
        ),
        ...settledReply("DELIVERY_COMPLETE"),
      ];
      const messages = sentMessages(viewOf(events)).get("turn-1:assistant");
      expect(
        messages?.flatMap((item) => (item.chart ? [item.chart] : []))
      ).toEqual([{ id: chartId, beforeText: true }]);
      expect(messages?.flatMap((item) => item.parts)).toMatchObject(
        (followUp ? [text, "비교할까요?"] : [text]).map((value) => ({
          text: value,
        }))
      );
    }
  );

  it("keeps the follow-up and attachment when an explicit send repeats the instant answer", () => {
    const answer = "수익률은 25%예요.\n\n계산 기준은 취득가예요.";
    const file = "https://example.com/return.pdf";
    const followUp = "계산식을 볼까요?";
    const sent = toolResult("send_message", {
      kind: "message",
      purpose: "final",
      bubbles: ["수익률은 25%예요.", "계산 기준은 취득가예요.", followUp],
      attachments: [{ kind: "file", url: file }],
    });
    const handoff = toolResult(
      "start-chat-task",
      { status: "running" },
      "2026-09-01T12:00:02.000Z",
      "completed",
      "handoff",
      { ...mixedHandoff, immediateAnswer: answer }
    );
    const messages = sentMessages(
      viewOf([...inputTurn(), ...sent, ...handoff])
    ).get("turn-1:assistant");
    expect(messages).toMatchObject([
      { purpose: "immediate", parts: [{ text: answer }] },
      {
        purpose: "final",
        parts: [{ text: followUp }, { type: "file", url: file }],
      },
      { purpose: "progress", parts: [{ text: mixedHandoff.acknowledgement }] },
    ]);
  });

  it("shows the first research acknowledgement immediately and keeps it on replay", () => {
    const at = "2026-09-01T12:00:01.000Z";
    const scope = { runId: "run-call-web_search", turnId: "turn-1" };
    const research = toolResult("web_search", {});
    const text = "코스피 최근 흐름부터 확인해 볼게요.";
    const running = [
      ...inputTurn(),
      ...research.slice(0, 1),
      streamed(
        {
          type: "content.completed",
          data: {
            kind: "text",
            partId: "part-progress",
            phase: "narration",
            runId: scope.runId,
            value: text,
          },
          scope,
        },
        at
      ),
      ...research.slice(1, 2),
    ];
    const progress = {
      id: "turn-1:assistant:progress",
      parts: [{ state: "done", text, type: "text" }],
      purpose: "progress",
      timestamp: at,
    };
    expect(sentMessages(viewOf(running)).get("turn-1:assistant")).toEqual([
      progress,
    ]);

    const completed = [
      ...running,
      ...toolResult(
        "send_message",
        { kind: "message", purpose: "progress", text: "A late update" },
        "2026-09-01T12:00:02.000Z"
      ),
      ...settledReply("The answer from the release."),
    ];
    expect(sentMessages(viewOf(completed)).get("turn-1:assistant")).toEqual([
      progress,
      expect.objectContaining({
        id: "turn-1:assistant:final-reply",
        purpose: "final",
        parts: [
          expect.objectContaining({ text: "The answer from the release." }),
        ],
      }),
    ]);
  });

  it("renders a final answer in ordered bubbles, with attachments on the last one", () => {
    const events = [
      ...inputTurn(),
      ...toolResult("send_message", {
        kind: "message",
        purpose: "final",
        bubbles: [
          "**The takeaway**",
          "- Revenue grew\n- Margins improved\n\n[Official release](https://example.com/release)",
        ],
        attachments: [{ kind: "file", url: "https://example.com/release.pdf" }],
      }),
    ];
    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      expect.objectContaining({
        id: "turn-1:assistant:call-send_message:bubble-1",
        parts: [{ state: "done", type: "text", text: "**The takeaway**" }],
        timestamp: "2026-09-01T12:00:01.000Z",
        hideTimestamp: true,
      }),
      expect.objectContaining({
        id: "turn-1:assistant:call-send_message:bubble-2",
        parts: [
          expect.objectContaining({
            text: "- Revenue grew\n- Margins improved\n\n[Official release](https://example.com/release)",
          }),
          expect.objectContaining({
            type: "file",
            url: "https://example.com/release.pdf",
          }),
        ],
        timestamp: "2026-09-01T12:00:01.000Z",
      }),
    ]);
  });

  it("splits a long single WebChat answer at a paragraph and keeps its source attached", () => {
    const first = `**Results**\n- ${"Data center growth drove revenue. ".repeat(7).trim()}`;
    const second = `**Next quarter**\n- ${"Watch the company's gross margin. ".repeat(7).trim()}`;
    const source = "[Official release](https://example.com/release)";
    const events = [
      ...inputTurn(),
      ...toolResult("send_message", {
        kind: "message",
        purpose: "final",
        text: `${first}\n\n${second}\n\n${source}`,
      }),
    ];

    const messages = sentMessages(viewOf(events)).get("turn-1:assistant");
    expect(messages?.map(({ parts }) => parts)).toEqual([
      [{ state: "done", text: first, type: "text" }],
      [{ state: "done", text: `${second}\n\n${source}`, type: "text" }],
    ]);
  });

  it("breaks dense prose into paragraphs and splits its closing question", () => {
    const overview =
      "물론이죠! 실적이나 공시 분석부터 시장 흐름 정리, 관심 종목 비교까지 리서치는 바로 도와드릴 수 있어요.";
    const detail = "실제 매수나 매도 주문만 직접 하시면 돼요.";
    const question = "요즘 눈여겨보는 종목이나 궁금한 섹터가 있어요?";
    const events = [
      ...inputTurn(),
      ...toolResult("send_message", {
        kind: "message",
        purpose: "final",
        text: `${overview} ${detail} ${question}`,
      }),
    ];
    const messages = sentMessages(viewOf(events)).get("turn-1:assistant");

    expect(messages?.map(({ parts }) => parts)).toEqual([
      [{ state: "done", text: `${overview}\n\n${detail}`, type: "text" }],
      [{ state: "done", text: question, type: "text" }],
    ]);
  });

  it.each(["\n", " "])(
    "renders literal bullet markers separated by %j as a Markdown list",
    (separator) => {
      const events = [
        ...inputTurn(),
        ...toolResult("send_message", {
          kind: "message",
          purpose: "final",
          bubbles: [
            "두 가지가 눈에 띄어요.",
            `• **반도체 수급:** 업황 변화를 봐요.${separator}• **금리 부담:** 정책 방향을 봐요.`,
          ],
        }),
      ];

      const listBubble = sentMessages(viewOf(events)).get(
        "turn-1:assistant"
      )?.[1];
      expect(listBubble?.parts).toEqual([
        {
          state: "done",
          text: "- **반도체 수급:** 업황 변화를 봐요.\n- **금리 부담:** 정책 방향을 봐요.",
          type: "text",
        },
      ]);
    }
  );

  it("keeps an explicit progress message and delivers a completed short answer without progress", () => {
    const progressEvents = [
      ...inputTurn(),
      ...toolResult("send_message", {
        kind: "message",
        purpose: "progress",
        text: "I will check the release.",
      }),
    ];
    expect(
      sentMessages(viewOf(progressEvents)).get("turn-1:assistant")
    ).toEqual([
      expect.objectContaining({
        purpose: "progress",
        parts: [expect.objectContaining({ text: "I will check the release." })],
      }),
    ]);
    expect(
      sentMessages(
        viewOf([...inputTurn(), ...settledReply("One short answer.")])
      ).get("turn-1:assistant")
    ).toEqual([
      expect.objectContaining({
        purpose: "final",
        parts: [expect.objectContaining({ text: "One short answer." })],
      }),
    ]);
  });

  it("keeps one explicit final send and never exposes the model reply for a Linq turn", () => {
    const events = [
      ...inputTurn(),
      ...toolResult("send_message", {
        kind: "message",
        purpose: "final",
        text: "Delivered answer.",
      }),
      ...toolResult(
        "send_message",
        { kind: "message", purpose: "final", text: "Duplicate answer." },
        "2026-09-01T12:00:02.000Z",
        "completed",
        "retry"
      ),
      ...settledReply("Internal duplicate."),
    ];
    expect(sentMessages(viewOf(events)).get("turn-1:assistant")).toEqual([
      expect.objectContaining({
        purpose: "final",
        parts: [expect.objectContaining({ text: "Delivered answer." })],
      }),
    ]);
    expect(
      sentMessages(
        viewOf([
          ...inputTurn("channel:linq"),
          ...settledReply("Internal reply."),
        ])
      ).has("turn-1:assistant")
    ).toBe(false);
  });

  it.each(["failed", "rejected"] as const satisfies readonly CallOutcome[])(
    "ignores %s send_message results",
    (status) => {
      const events = [
        ...toolResult(
          "send_message",
          { kind: "message", text: "This was not delivered." },
          "2026-09-01T12:00:01.000Z",
          status
        ),
      ];

      expect(sentMessages(viewOf(events)).has("turn-1:assistant")).toBe(false);
      expect(imessageTimestamps(events).has("turn-1:assistant")).toBe(false);
    }
  );
});

const groupHandoff = {
  acknowledgement: "각 자료를 확인해 볼게요.",
  assignments: [
    { title: "AMD", assignment: "Check AMD earnings." },
    { title: "Samsung", assignment: "Check the Samsung filing." },
  ],
};

function inputTurn(channel = "channel:eve") {
  const at = "2026-09-01T12:00:00.000Z";
  const deliveryId = "input-1";
  const turnId = "turn-1";
  return [
    streamed(
      { type: "delivery.admitted", data: { deliveryId, source: { channel } } },
      at
    ),
    streamed(
      {
        type: "turn.started",
        data: { turnId, cause: { deliveryId }, follows: null },
      },
      at
    ),
    streamed(
      {
        type: "delivery.consumed",
        data: {
          deliveryId,
          turnId,
          parts: [{ kind: "text", text: "Read the release." }],
        },
      },
      at
    ),
  ];
}

function settledReply(text: string) {
  const at = "2026-09-01T12:00:03.000Z";
  const turnId = "turn-1";
  const runId = "run-reply";
  return [
    streamed(
      {
        type: "model.requested",
        data: { runId, owner: { turnId } },
        scope: { runId, turnId },
      },
      at
    ),
    ...completedMessage(text, at),
    streamed(
      {
        type: "turn.settled",
        data: { turnId, outcome: "completed", reply: ["part-reply"] },
      },
      at
    ),
  ];
}

function toolResult(
  toolName: string,
  output: JsonValue,
  at = "2026-09-01T12:00:01.000Z",
  outcome: CallOutcome = "completed",
  callId = `call-${toolName}`,
  input: JsonValue = {}
): SessionStreamEvent[] {
  const scope = { runId: `run-${callId}`, turnId: "turn-1" };
  return [
    streamed(
      {
        data: { owner: { turnId: "turn-1" }, runId: scope.runId },
        scope,
        type: "model.requested",
      },
      at
    ),
    streamed(
      {
        data: {
          callId,
          capability: { kind: "tool", name: toolName },
          input,
          owner: { runId: scope.runId },
        },
        scope,
        type: "call.requested",
      },
      at
    ),
    streamed(
      {
        data:
          outcome === "completed"
            ? { callId, outcome, output }
            : {
                callId,
                error: { code: "tool_failed", message: "Not delivered." },
                outcome,
              },
        scope,
        type: "call.settled",
      },
      at
    ),
  ];
}

function completedMessage(value: string, at: string): SessionStreamEvent[] {
  return [
    streamed(
      {
        data: {
          kind: "text",
          partId: "part-reply",
          phase: "reply",
          runId: "run-reply",
          value,
        },
        scope: { runId: "run-reply", turnId: "turn-1" },
        type: "content.completed",
      },
      at
    ),
  ];
}

let nextLine = 0;

function streamed(fact: SessionEvent, at: string): SessionStreamEvent {
  const line = nextLine;
  nextLine += 1;
  return {
    ...fact,
    meta: { at, endOfLine: true, position: { index: 0, line } },
  };
}

function viewOf(events: readonly SessionStreamEvent[]) {
  return foldEvents(emptySessionView(), events);
}
