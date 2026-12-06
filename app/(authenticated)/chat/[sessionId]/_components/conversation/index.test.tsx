import {
  conversationOf,
  type SessionEvent,
  type SessionStreamEvent,
} from "eve/client";
import { emptySessionView, foldEvents, type JsonValue } from "eve/events";
import type { EveMessage } from "eve/react";
import type { SessionReader } from "eve/sessions";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatConversation } from ".";
import {
  readLatestSessionHistory,
  readOlderSessionHistory,
} from "../../_lib/session-history";
import type { ChatAgent } from "../chat-agent";

type ConversationAgent = Pick<
  ChatAgent,
  | "error"
  | "events"
  | "messages"
  | "receivedAt"
  | "respond"
  | "status"
  | "submittedAt"
  | "view"
>;

describe("chat conversation", () => {
  it.each([true, false])(
    "orders a local follow-up before a later visible progress update (pending=%s)",
    (pending) => {
      const turnId = "turn-1";
      const firstAt = "2026-08-27T20:00:00.000Z";
      const committedAt = "2026-08-27T20:00:03.000Z";
      const sentAt = "2026-08-27T20:00:04.000Z";
      const seenAt = "2026-08-27T20:00:05.000Z";
      const acceptedAt = "2026-08-27T20:00:06.000Z";
      const correction = "미국것도";
      const progress = "국내 증시를 확인할게요.";
      const source = { channel: "channel:eve" };
      const flow = [
        streamed(
          { type: "delivery.admitted", data: { deliveryId: turnId, source } },
          firstAt
        ),
        streamed(
          {
            type: "turn.started",
            data: { turnId, cause: { deliveryId: turnId }, follows: null },
          },
          firstAt
        ),
        delivery(turnId, "오늘 증시 알려줘", firstAt),
        ...settledCall(
          "progress",
          "send_message",
          { kind: "message", purpose: "progress", text: progress },
          { at: committedAt }
        ),
      ];
      const followUpId = "follow-up";
      if (!pending)
        flow.push(
          streamed(
            {
              type: "delivery.admitted",
              data: { deliveryId: followUpId, source },
            },
            acceptedAt
          ),
          streamed(
            {
              type: "delivery.consumed",
              data: {
                deliveryId: followUpId,
                turnId,
                parts: [{ kind: "text", text: correction }],
              },
            },
            acceptedAt
          )
        );
      const conversation = conversationOf(flow);
      const optimistic: EveMessage = {
        id: followUpId,
        role: "user",
        metadata: { optimistic: true },
        parts: [{ type: "text", text: correction }],
      };
      const agent = {
        ...conversation,
        events: flow,
        messages: pending
          ? [...conversation.messages, optimistic]
          : conversation.messages,
        receivedAt: new Map([[committedAt, seenAt]]),
        respond: async () => undefined,
        status: "streaming",
        submittedAt: new Map([
          [pending ? followUpId : `${followUpId}:user`, sentAt],
        ]),
      } satisfies ConversationAgent;
      const markup = renderToStaticMarkup(
        <ChatConversation agent={agent} traceView="imessage" />
      );
      expect(markup).toContain(correction);
      expect(markup).toContain(progress);
      expect(markup.indexOf(correction)).toBeLessThan(markup.indexOf(progress));
      const seenEarlier = renderToStaticMarkup(
        <ChatConversation
          agent={{
            ...agent,
            receivedAt: new Map([[committedAt, committedAt]]),
          }}
          traceView="imessage"
        />
      );
      expect(seenEarlier.indexOf(progress)).toBeLessThan(
        seenEarlier.indexOf(correction)
      );
    }
  );
  it("embeds only the verified login handoff from the same turn", () => {
    const turnId = "turn-1";
    const liveViewUrl = "https://live.kernel.sh:8443/browser/live/test-token";
    const opening = [
      streamed({
        type: "delivery.admitted",
        data: { deliveryId: turnId, source: { channel: "channel:eve" } },
      }),
      streamed({
        type: "turn.started",
        data: { turnId, cause: { deliveryId: turnId }, follows: null },
      }),
      delivery(turnId, "직접 로그인할게요"),
    ];
    const render = (handoffUrl?: string) => {
      const events = [
        ...opening,
        ...(handoffUrl
          ? settledCall("browser", "run_browser", {
              status: "awaiting_login",
              images: [],
              message: "Login screen verified",
              loginHandoff: {
                browserSessionId: "browser-session",
                liveViewUrl: handoffUrl,
              },
            })
          : []),
        ...settledCall("answer", "send_message", {
          kind: "message",
          purpose: "final",
          text: `로그인 화면을 열었어요.\n\n[로그인 Live View](${liveViewUrl})`,
        }),
      ];
      const agent = {
        ...conversationOf(events),
        events,
        respond: async () => undefined,
        status: "ready",
      } satisfies ConversationAgent;
      return renderToStaticMarkup(
        <ChatConversation agent={agent} traceView="imessage" />
      );
    };

    const preview = render(liveViewUrl);
    expect(preview).toContain(`src="${liveViewUrl}?readOnly=true"`);
    expect(preview).toContain("이 화면에서 로그인");
    expect(preview).not.toContain(">로그인 Live View<");
    expect(render()).not.toContain("<iframe");
    expect(render("not a URL")).not.toContain("<iframe");
  });

  it("restores a price follow-up with the new interactive chart, its original chart link and a reply action", () => {
    const chartId = "d0d94229-7fbb-476c-a1cf-3047dab7704b";
    const original = "06ba24c1-8fe1-4be3-ab81-772cd965df8a";
    const finding = {
      id: `chart:${original}`,
      chartId,
      originMessageId: "quoted:user",
      originText: "종가까지 50일선을 지킬까?",
      text: "50일선을 지키는지 보셨죠. 이번 종가는 50일선 위였어요.",
      sourceUrl: `/charts/${original}`,
      sourceLabel: "이전에 본 차트",
      createdAt: "2026-12-02T01:00:00.000Z",
    };
    const markup = renderToStaticMarkup(
      <ChatConversation
        agent={{
          events: [],
          messages: [],
          respond: async () => undefined,
          status: "ready",
          view: emptySessionView(),
        }}
        findings={[finding]}
        onReply={() => undefined}
        traceView="imessage"
      />
    );
    expect(markup.split(`src="/charts/${chartId}"`)).toHaveLength(2);
    expect(markup).toContain(`href="${finding.sourceUrl}"`);
    expect(markup).toContain(finding.originText);
    expect(markup).toContain('aria-label="이 메시지에 답장"');
  });

  it("restores the final verified quote exactly once without a send_message and suppresses it for interrupted turns or earlier steps", () => {
    const turnId = "turn-1";
    const quoteText =
      "NVDA quote **121.25 USD** · [Toss Securities](https://developers.tossinvest.com/docs/market-data)";
    const opening = [
      streamed({
        type: "delivery.admitted",
        data: { deliveryId: turnId, source: { channel: "channel:eve" } },
      }),
      streamed({
        type: "turn.started",
        data: { turnId, cause: { deliveryId: turnId }, follows: null },
      }),
      delivery(turnId, "NVDA quote?"),
    ];
    const quoteEvents = settledCall(
      "price",
      "get_market_quote",
      { status: "available", webChatPriceReply: quoteText },
      { input: { reply_language: "en" } }
    );
    const finishing = streamed({
      type: "model.settled",
      data: {
        runId: "run_price",
        outcome: "completed",
        finishReason: "tool-calls",
      },
    });
    const end = (outcome: "completed" | "cancelled") =>
      streamed({ type: "turn.settled", data: { turnId, outcome, reply: [] } });
    const render = (extra: SessionStreamEvent[]) => {
      const events = [...opening, ...quoteEvents, finishing, ...extra];
      const agent = {
        ...conversationOf(events),
        events,
        error: undefined,
        respond: async () => undefined,
        status: "ready",
      } satisfies ConversationAgent;
      return renderToStaticMarkup(
        <ChatConversation agent={agent} traceView="imessage" />
      );
    };
    const final = render([end("completed")]);
    expect(final).toContain("121.25 USD");
    expect(final.match(/data-message-purpose="final"/gu)).toHaveLength(1);
    expect(render([end("cancelled")])).not.toContain("121.25 USD");
    const later = [
      ...settledCall("later", "send_message", {
        kind: "message",
        purpose: "final",
        text: "Verified longer answer.",
      }),
      streamed({
        type: "model.settled",
        data: {
          runId: "run_later",
          outcome: "completed",
          finishReason: "tool-calls",
        },
      }),
      end("completed"),
    ];
    expect(render(later)).toContain("Verified longer answer.");
    expect(render(later)).not.toContain("121.25 USD");
  });

  it("publishes parallel verified prices once and preserves the immediate price when a worker starts in the same step", () => {
    const turnId = "turn-1",
      runId = "run_prices",
      scope = { turnId, runId };
    const call = (
      callId: string,
      name: string,
      output: JsonValue,
      input: JsonValue = {}
    ) => [
      streamed({
        type: "call.requested",
        scope,
        data: {
          callId,
          capability: { kind: "tool", name },
          owner: { runId },
          input,
        },
      }),
      streamed({
        type: "call.settled",
        scope,
        data: { callId, outcome: "completed", output },
      }),
    ];
    const render = (siblings: SessionStreamEvent[]) => {
      const events = [
        streamed({
          type: "delivery.admitted",
          data: { deliveryId: turnId, source: { channel: "channel:eve" } },
        }),
        streamed({
          type: "turn.started",
          data: { turnId, cause: { deliveryId: turnId }, follows: null },
        }),
        delivery(turnId, "NVDA and AAPL?"),
        streamed({
          type: "model.requested",
          scope,
          data: { runId, owner: { turnId } },
        }),
        ...call("nvda", "get_market_quote", {
          status: "available",
          webChatPriceReply: "121.25 USD",
          webChatPriceLabel: "NVDA",
        }),
        ...siblings,
        streamed({
          type: "model.settled",
          data: { runId, outcome: "completed", finishReason: "tool-calls" },
        }),
        streamed({
          type: "turn.settled",
          data: { turnId, outcome: "completed", reply: [] },
        }),
      ].map((entry, line) =>
        Object.assign({}, entry, {
          meta: { ...entry.meta, position: { line, index: 0 } },
        })
      );
      const agent = {
        ...conversationOf(events),
        events,
        error: undefined,
        respond: async () => undefined,
        status: "ready",
      } satisfies ConversationAgent;
      return renderToStaticMarkup(
        <ChatConversation agent={agent} traceView="imessage" />
      );
    };
    const both = render(
      call("aapl", "get_market_candles", {
        status: "available",
        webChatPriceReply: "98.75 USD",
        webChatPriceLabel: "AAPL",
      })
    );
    expect(both.match(/121\.25 USD/gu)).toHaveLength(1);
    expect(both).toContain("NVDA · 121.25 USD");
    expect(both).toContain("AAPL · 98.75 USD");
    const withTask = render(
      call(
        "task",
        "start-chat-task",
        { taskId: "task-x", status: "running" },
        { acknowledgement: "Checking the filing." }
      )
    );
    expect(withTask).toContain('data-message-purpose="immediate"');
    expect(withTask).toContain("121.25 USD");
    expect(withTask).toContain("Checking the filing.");
  });

  it("restores a persisted discovery exactly once even with no Eve history, with its official source and reply action", () => {
    const finding = {
      id: "33888860-8a80-43e8-85d1-f69c886caf26",
      text: "장비사에 첫 확정 발주가 공시됐습니다. 납품과 매출 인식은 미확인입니다.",
      originText: "장비사에 실제 주문이 나갔는지 궁금해",
      originMessageId: "old:user",
      sourceUrl: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261201000001",
      sourceLabel: "[새봄장비] 단일판매ㆍ공급계약 체결",
      createdAt: "2026-12-01T03:00:00.000Z",
    };
    const idle = {
      events: [],
      messages: [],
      respond: async () => undefined,
      status: "ready",
      view: emptySessionView(),
    } satisfies ConversationAgent;
    const markup = renderToStaticMarkup(
      <ChatConversation
        agent={idle}
        findings={[finding]}
        onReply={() => undefined}
        traceView="imessage"
      />
    );
    expect(markup.split(finding.text)).toHaveLength(2);
    expect(markup).toContain(finding.originText);
    expect(markup).toContain(`href="${finding.sourceUrl}"`);
    expect(markup).toContain(finding.sourceLabel);
    expect(markup).toContain('aria-label="이 메시지에 답장"');
    expect(markup).toContain(`dateTime="${finding.createdAt}"`);
    expect(markup).not.toContain('href="#message-old');
  });

  it("places a published finding between the delivered progress and chart answer to another question", () => {
    const chartId = "d0d94229-7fbb-476c-a1cf-3047dab7704b";
    const events = [
      delivery("turn-1", "발주를 보고 싶어", "2026-12-01T01:00:00.000Z"),
      delivery("turn-2", "별개의 조사", "2026-12-01T02:00:00.000Z"),
      ...settledCall(
        "progress",
        "send_message",
        {
          kind: "message",
          purpose: "progress",
          text: "별개의 조사를 시작합니다.",
        },
        { turnId: "turn-2", at: "2026-12-01T02:01:00.000Z" }
      ),
      ...settledCall(
        "final",
        "send_message",
        {
          kind: "message",
          purpose: "final",
          text: "별개 조사 결과입니다.",
          chartId,
        },
        { turnId: "turn-2", at: "2026-12-01T02:03:00.000Z" }
      ),
    ];
    const agent = {
      events,
      messages: [
        message("turn-1:user", "발주를 보고 싶어"),
        message("turn-2:user", "별개의 조사"),
        {
          id: "turn-2:assistant",
          role: "assistant",
          parts: [],
          metadata: { status: "complete", turnId: "turn-2" },
        },
      ],
      respond: async () => undefined,
      status: "ready",
      view: viewOf(events),
    } satisfies ConversationAgent;
    const finding = {
      id: "33888860-8a80-43e8-85d1-f69c886caf26",
      text: "이전에 보던 장비 발주가 확인됐습니다.",
      originText: "발주를 보고 싶어",
      originMessageId: "turn-1:user",
      sourceUrl: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261201000001",
      sourceLabel: "공시 원문",
      createdAt: "2026-12-01T02:02:00.000Z",
    };
    const markup = renderToStaticMarkup(
      <ChatConversation
        agent={agent}
        findings={[finding]}
        traceView="imessage"
      />
    );
    expect(markup).toMatch(
      /별개의 조사를 시작합니다.*?이전에 보던 장비 발주가 확인됐습니다.*?별개 조사 결과입니다/s
    );
    expect(markup).toContain('href="#message-turn-1%3Auser"');
    expect(markup).toContain(`href="${finding.sourceUrl}"`);
    const chartSource = `src="/charts/${chartId}"`;
    expect(markup.split(chartSource)).toHaveLength(2);
    expect(markup.indexOf(chartSource)).toBeGreaterThan(
      markup.indexOf("별개 조사 결과입니다.")
    );
    const trace = renderToStaticMarkup(
      <ChatConversation agent={agent} findings={[finding]} traceView="trace" />
    );
    expect(trace).not.toContain(finding.text);
  });
  it("shows an accessible typing indicator before the runtime sends events", () => {
    const agent = {
      events: [],
      messages: [message("turn-1:user", "Look at NVIDIA")],
      respond: async () => undefined,
      status: "submitted",
      view: emptySessionView(),
    } satisfies ConversationAgent;

    const markup = renderToStaticMarkup(
      <ChatConversation agent={agent} traceView="imessage" />
    );
    expect(markup).toContain("<output");
    expect(markup).toContain("답변을 준비하고 있어요.");
  });

  it("renders a final answer as separate bubbles with formatted text and a named source", () => {
    const events = settledCall("call_send_message", "send_message", {
      kind: "message",
      purpose: "final",
      bubbles: [
        "**The takeaway**",
        "- Revenue grew\n- Margins improved\n\n[Official release](https://example.com/release)",
      ],
    });
    const agent = {
      events,
      messages: [
        message("turn-1:user", "What changed?"),
        { id: "turn-1:assistant", parts: [], role: "assistant" },
      ],
      respond: async () => undefined,
      status: "ready",
      view: viewOf(events),
    } satisfies ConversationAgent;

    const markup = renderToStaticMarkup(
      <ChatConversation agent={agent} traceView="imessage" />
    );
    expect(markup.match(/data-message-purpose="final"/g)).toHaveLength(2);
    expect(markup).toContain('data-streamdown="strong">The takeaway');
    expect(markup).toMatch(/<li[^>]*>Revenue grew<\/li>/);
    expect(markup).toContain("Official release");
    expect(markup).not.toContain("답변을 준비하고 있어요.");
  });

  it("renders each delivered main and worker chart once in the live transcript and in restored history", async () => {
    const mainChart = "3609c6fc-628b-4d77-8916-82d3169fd80c";
    const workerChart = "cde65494-b7c2-4bfa-8377-fc6ca2ec4ee8";
    const result = {
      kind: "message",
      purpose: "final",
      chartId: mainChart,
      bubbles: ["가격 변동을 확인했어요.", "거래량도 볼까요?"],
    };
    const turnId = "turn-1";
    nextLine = 0;
    const events = [
      streamed({
        type: "delivery.admitted",
        data: { deliveryId: turnId, source: { channel: "channel:eve" } },
      }),
      streamed({
        type: "turn.started",
        data: { turnId, follows: null, cause: { deliveryId: turnId } },
      }),
      delivery(turnId, "가격 변동을 확인해 주세요."),
      ...settledCall("chart", "create_price_chart", { chartId: mainChart }),
      ...settledCall("answer", "send_message", result, { input: result }),
      streamed({
        type: "turn.settled",
        data: { turnId, outcome: "completed", reply: [] },
      }),
    ];
    const reader = {
      id: "chart-chat",
      async *stream({ startIndex = 0 } = {}) {
        yield* events.slice(startIndex);
      },
    } satisfies SessionReader;
    const task = {
      id: "comparison",
      originMessageId: "turn-1:user",
      originText: "가격 변동을 확인해 주세요.",
      title: "업종 비교",
      status: "completed" as const,
      result: "업종과 비교했어요.",
      chartId: workerChart,
      followUp: "다른 기간도 비교할까요?",
      createdAt: "2026-08-27T20:00:00.000Z",
      finishedAt: "2026-08-27T20:01:00.000Z",
    };
    const render = (
      transcript: readonly SessionStreamEvent[],
      status: ConversationAgent["status"],
      taskComplete = true
    ) =>
      renderToStaticMarkup(
        <ChatConversation
          agent={{
            ...conversationOf(transcript),
            events: transcript,
            respond: async () => undefined,
            status,
          }}
          tasks={[
            taskComplete
              ? task
              : { ...task, status: "running", finishedAt: null },
          ]}
          traceView="imessage"
        />
      );
    const early = events.map((event) =>
      event.type === "call.settled" && event.data.callId === "chart"
        ? {
            ...event,
            data: {
              ...event.data,
              output: {
                status: "chart_ready",
                delivery: "chart_first",
                id: mainChart,
              },
            },
          }
        : event
    );
    const chartSrc = `src="/charts/${mainChart}"`;
    const preview = render(early.slice(0, 6), "streaming", false);
    expect(preview).toContain(chartSrc);
    expect(preview).not.toContain("가격 변동을 확인했어요.");
    const finished = render(early, "ready", false);
    expect(finished.split(chartSrc)).toHaveLength(2);
    expect(finished.indexOf(chartSrc)).toBeLessThan(
      finished.indexOf("가격 변동을 확인했어요.")
    );

    // Snapshot creation and a requested send have no user-visible delivery yet.
    expect(render(events.slice(0, -2), "streaming", false)).not.toContain(
      "<iframe"
    );
    const latest = await readLatestSessionHistory(reader);
    const older = await readOlderSessionHistory(reader, latest.endIndex);
    for (const markup of [
      render(events.slice(0, -1), "streaming"),
      render(latest.events, "ready"),
      render(older.events, "ready"),
    ]) {
      expect(markup.match(/<iframe/g)).toHaveLength(2);
      for (const [chart, answer, followUp] of [
        [mainChart, "가격 변동을 확인했어요.", "거래량도 볼까요?"],
        [workerChart, task.result, task.followUp],
      ] as const) {
        const src = `src="/charts/${chart}"`;
        expect(markup).toContain(src);
        expect(markup).toContain(`href="/charts/${chart}"`);
        expect(markup.indexOf(src)).toBeGreaterThan(markup.indexOf(answer));
        expect(markup.indexOf(src)).toBeLessThan(markup.indexOf(followUp));
      }
    }
  });

  it("keeps a multi-bubble reply before the next question and timestamps only its last bubble", () => {
    const earlier = "I hold the stock.";
    const later = "Check the briefing.";
    const answerAt = "2026-08-27T20:00:00.000Z";
    const events = [
      delivery("turn-1", earlier, "2026-08-27T19:59:59.000Z"),
      ...settledCall("first-answer", "send_message", {
        kind: "message",
        purpose: "final",
        bubbles: ["Holder context.", "Which issue matters?"],
      }),
      delivery("turn-2", later, "2026-08-27T20:02:00.000Z"),
      ...settledCall(
        "second-progress",
        "send_message",
        { kind: "message", purpose: "progress", text: "Checking the filing." },
        { turnId: "turn-2", at: "2026-08-27T20:02:03.000Z" }
      ),
      ...settledCall(
        "second-answer",
        "send_message",
        { kind: "message", purpose: "final", text: "Briefing details." },
        { turnId: "turn-2", at: "2026-08-27T20:02:10.000Z" }
      ),
    ];
    const agent = {
      events,
      messages: [
        message("turn-1:user", earlier),
        { id: "turn-1:assistant", role: "assistant", parts: [] },
        message("turn-2:user", later),
        { id: "turn-2:assistant", role: "assistant", parts: [] },
      ],
      respond: async () => undefined,
      status: "ready",
      view: viewOf(events),
    } satisfies ConversationAgent;

    const markup = renderToStaticMarkup(
      <ChatConversation agent={agent} traceView="imessage" />
    );
    expect(markup).toMatch(
      /I hold the stock\..*?Holder context\..*?Which issue matters\?.*?Check the briefing\..*?Checking the filing\..*?Briefing details\./s
    );
    const clock = 'dateTime="' + answerAt + '"';
    expect(markup.split(clock)).toHaveLength(2);
    expect(markup.indexOf(clock)).toBeGreaterThan(
      markup.indexOf("Which issue matters?")
    );
    expect(markup.indexOf(clock)).toBeLessThan(markup.indexOf(later));
  });

  it("shows send_message output instead of assistant stream text", () => {
    const events = [
      delivery("turn-1", "What happened?", "2026-08-27T19:59:59.000Z"),
      ...settledCall("call_send_message", "send_message", {
        kind: "message",
        purpose: "final",
        text: "The visible iMessage response.",
      }),
    ];
    const agent = {
      messages: [
        message("turn-1:user", "What happened?"),
        {
          id: "turn-1:assistant",
          metadata: { status: "complete", turnId: "turn-1" },
          parts: [
            {
              state: "done",
              stepIndex: 0,
              text: "Internal assistant narration",
              type: "text",
            },
            {
              state: "done",
              stepIndex: 1,
              text: "DELIVERY_COMPLETE",
              type: "text",
            },
          ],
          role: "assistant",
        },
      ],
      error: undefined,
      events,
      respond: async () => undefined,
      status: "ready",
      view: viewOf(events),
    } satisfies ConversationAgent;

    const markup = renderToStaticMarkup(
      <ChatConversation agent={agent} traceView="imessage" />
    );

    expect(markup).toContain("What happened?");
    expect(markup).toContain("The visible iMessage response.");
    expect(markup).toContain('data-message-purpose="final"');
    expect(markup).not.toContain('href="#message-turn-1%3Auser"');
    expect(markup).not.toContain("Internal assistant narration");
    expect(markup).not.toContain("DELIVERY_COMPLETE");
  });

  it("renders the instant answer before the handoff, then the notice and the worker's quoted result", () => {
    const text = "The return is **25%**.";
    const input = {
      title: "Alphabet growth",
      assignment: "Compare Alphabet's quarterly growth.",
      acknowledgement: "I’ll check Alphabet’s growth.",
    };
    const origin = "Calculate the return and check Alphabet.";
    const firstAt = "2026-08-27T19:59:59.000Z";
    const request = [
      streamed(
        {
          data: { deliveryId: "turn-1", source: { channel: "channel:eve" } },
          type: "delivery.admitted",
        },
        firstAt
      ),
      streamed(
        {
          data: {
            turnId: "turn-1",
            cause: { deliveryId: "turn-1" },
            follows: null,
          },
          type: "turn.started",
        },
        firstAt
      ),
      delivery("turn-1", origin, firstAt),
    ];
    const direct = settledCall(
      "instant",
      "send-immediate-answer",
      { text },
      { input: { text } }
    );
    const before = [...request, ...direct.slice(0, 2)];
    const agent = {
      ...conversationOf(before),
      events: before,
      respond: async () => undefined,
      status: "streaming",
    } satisfies ConversationAgent;
    const instant = renderToStaticMarkup(
      <ChatConversation agent={agent} traceView="imessage" />
    );
    expect(instant).toMatch(/id="message-turn-1:assistant:immediate".*?25%/s);
    expect(instant).not.toContain('data-message-purpose="progress"');
    expect(instant).not.toContain("답변을 준비하고 있어요.");

    const handoff = settledCall(
      "handoff",
      "start-chat-task",
      { taskId: "research" },
      { input }
    );
    const handoffRequested = [...request, ...direct, ...handoff.slice(0, 2)];
    const running = renderToStaticMarkup(
      <ChatConversation
        agent={{
          ...agent,
          ...conversationOf(handoffRequested),
          events: handoffRequested,
        }}
        traceView="imessage"
      />
    );
    expect(running).toMatch(
      /data-message-purpose="immediate".*?25%.*?data-message-purpose="progress".*?I’ll check Alphabet’s growth\./s
    );
    expect(running).not.toContain("답변을 준비하고 있어요.");

    const later = "A separate question.";
    const events = [
      ...request,
      ...direct,
      ...handoff,
      delivery("turn-2", later, "2026-08-27T20:00:30.000Z"),
    ];
    const markup = renderToStaticMarkup(
      <ChatConversation
        agent={{
          ...agent,
          messages: [...agent.messages, message("turn-2:user", later)],
          events,
          status: "ready",
          view: viewOf(events),
        }}
        tasks={[
          {
            id: "research",
            originMessageId: "turn-1:user",
            originText: origin,
            title: input.title,
            status: "completed",
            result: "Alphabet result.",
            chartId: null,
            followUp: "Compare margins?",
            createdAt: "2026-08-27T20:00:05.000Z",
            finishedAt: "2026-08-27T20:01:00.000Z",
          },
        ]}
        traceView="imessage"
      />
    );
    expect(markup.match(/25%/g)).toHaveLength(1);
    expect(markup.match(/I’ll check Alphabet’s growth\./g)).toHaveLength(1);
    expect(markup).toMatch(
      /25%.*?I’ll check Alphabet’s growth\..*?A separate question\..*?href="#message-turn-1%3Auser".*?Alphabet result\..*?Compare margins\?/s
    );
  });

  it.each([false, true])(
    "quotes research results only when requests overlap (%s)",
    (overlap) => {
      const first = {
        id: "task-a",
        originMessageId: "turn-1:user",
        originText: "Look at NVIDIA",
        title: "NVIDIA",
        status: "completed" as const,
        result: "NVIDIA result",
        chartId: null,
        followUp: "Would you like to compare margins?",
        createdAt: "2026-08-27T20:00:05.000Z",
        finishedAt: "2026-08-27T20:01:00.000Z",
      };
      const second = {
        id: "task-b",
        originMessageId: "turn-2:user",
        originText: "Look at KOSPI",
        title: "KOSPI",
        status: "completed" as const,
        result: "KOSPI result",
        chartId: null,
        followUp: null,
        createdAt: "2026-08-27T20:00:35.000Z",
        finishedAt: "2026-08-27T20:01:15.000Z",
      };
      const messages = [message(first.originMessageId, first.originText)];
      const events = [delivery("turn-1", first.originText)];
      if (overlap) {
        messages.push(message(second.originMessageId, second.originText));
        events.push(
          delivery("turn-2", second.originText, "2026-08-27T20:00:30.000Z")
        );
      }
      const agent = {
        events,
        messages,
        respond: async () => undefined,
        status: "ready",
        view: viewOf(events),
      } satisfies ConversationAgent;

      const markup = renderToStaticMarkup(
        <ChatConversation
          agent={agent}
          tasks={overlap ? [first, second] : [first]}
          traceView="imessage"
        />
      );

      expect(markup).toContain("NVIDIA result");
      expect(markup).toContain("Would you like to compare margins?");
      expect(markup.match(/data-message-purpose="final"/g)).toHaveLength(
        overlap ? 3 : 2
      );
      expect(markup.includes('href="#message-turn-1%3Auser"')).toBe(overlap);
      expect(markup.includes('href="#message-turn-2%3Auser"')).toBe(overlap);
    }
  );

  it("shows each sibling result when it finishes and keeps the other assignment addressable", () => {
    const originMessageId = "turn-1:user";
    const originText = "Check the earnings and the filing.";
    const events = [delivery("turn-1", originText)];
    const agent = {
      events,
      messages: [message(originMessageId, originText)],
      respond: async () => undefined,
      status: "ready",
      view: viewOf(events),
    } satisfies ConversationAgent;
    const earnings = {
      id: "earnings",
      originMessageId,
      originText,
      title: "AMD 실적",
      status: "running" as const,
      result: null,
      chartId: null,
      followUp: null,
      createdAt: "2026-08-27T20:00:04.000Z",
      finishedAt: null,
    };
    const filing = {
      ...earnings,
      id: "filing",
      title: "삼성전자 공시",
      status: "completed" as const,
      result: "Filing result",
      createdAt: "2026-08-27T20:00:05.000Z",
      finishedAt: "2026-08-27T20:00:12.000Z",
    };
    const render = (earningsDone: boolean) =>
      renderToStaticMarkup(
        <ChatConversation
          agent={agent}
          onCancelTask={async () => undefined}
          onReply={() => undefined}
          tasks={[
            earningsDone
              ? {
                  ...earnings,
                  status: "completed",
                  result: "Earnings result",
                  finishedAt: "2026-08-27T20:00:21.000Z",
                }
              : earnings,
            filing,
          ]}
          traceView="imessage"
        />
      );

    const partial = render(false);
    expect(partial).toContain('aria-label="AMD 실적 중지"');
    expect(partial).not.toContain('aria-label="삼성전자 공시 중지"');
    expect(partial).toContain('aria-label="AMD 실적에 답장"');
    expect(partial).toContain('aria-label="삼성전자 공시에 답장"');
    expect(partial).toContain("조사 중");
    expect(partial).toContain("Filing result");
    expect(partial).not.toContain("Earnings result");
    const complete = render(true);
    expect(complete).not.toContain("조사 중");
    expect(complete.match(/Filing result/g)).toHaveLength(1);
    expect(complete.match(/Earnings result/g)).toHaveLength(1);
    expect(complete.indexOf("Filing result")).toBeLessThan(
      complete.indexOf("Earnings result")
    );
  });

  it("does not insert a task control into the chat while research runs", () => {
    const agent = {
      events: [],
      messages: [message("turn-1:user", "Look at the stock")],
      respond: async () => undefined,
      status: "ready",
      view: emptySessionView(),
    } satisfies ConversationAgent;
    const markup = renderToStaticMarkup(
      <ChatConversation
        agent={agent}
        tasks={[
          {
            id: "task-1",
            originMessageId: "turn-1:user",
            originText: "Look at the stock",
            title: "Background research controls",
            status: "running",
            result: null,
            chartId: null,
            followUp: null,
            createdAt: "2026-08-27T20:00:05.000Z",
            finishedAt: null,
          },
        ]}
        traceView="imessage"
      />
    );

    expect(markup).toContain("Look at the stock");
    expect(markup).not.toContain("Background research controls");
    expect(markup).not.toContain("중지");
  });

  it("keeps the previous visible message while a filtered assistant shell is pending", () => {
    const cancellationText =
      "Background task task_worker (browser-agent) is cancelled.";
    const visibleMessage = message("visible-turn:user", "Keep this visible");
    const hiddenDelivery = message("task-delivery:user", cancellationText);
    const hiddenShell = {
      id: "task-delivery:assistant",
      metadata: { status: "streaming", turnId: "task-delivery" },
      parts: [],
      role: "assistant",
    } satisfies EveMessage;
    const events = [
      ...settledCall(
        "call_worker",
        "browser-agent",
        { agentId: "agent_worker", status: "working", taskId: "task_worker" },
        { kind: "agent" }
      ),
      ...settledCall("call_cancel", "task_cancel", {
        tasks: [
          {
            metadata: { name: "browser-agent" },
            status: "cancelled",
            taskId: "task_worker",
          },
        ],
      }),
      delivery("task-delivery", cancellationText),
    ];
    const agent = {
      error: undefined,
      events,
      messages: [visibleMessage, hiddenDelivery, hiddenShell],
      respond: async () => undefined,
      status: "streaming",
      view: viewOf(events),
    } satisfies ConversationAgent;

    const markup = renderToStaticMarkup(
      <ChatConversation agent={agent} traceView="imessage" />
    );

    expect(markup).toContain("Keep this visible");
    expect(markup).not.toContain("Thinking");
    expect(markup).not.toContain("is cancelled");
  });

  it("offers to reload unavailable task results while keeping the original question", () => {
    const agent = {
      events: [],
      messages: [message("turn-1:user", "Check two filings")],
      respond: async () => undefined,
      status: "ready",
      view: emptySessionView(),
    } satisfies ConversationAgent;
    const markup = renderToStaticMarkup(
      <ChatConversation
        agent={agent}
        onRetryTasks={() => undefined}
        traceView="imessage"
      />
    );
    expect(markup).toContain("Check two filings");
    expect(markup).toContain("조사 상태를 불러오지 못했어요.");
    expect(markup).toContain("다시 확인");
  });
  it.each([
    ["Internal runtime failure", "Request failed", "Internal runtime failure"],
    [
      "Failed to send the session message.",
      "메시지 전송 실패",
      "다시 보내주세요.",
    ],
  ])(
    "shows the relevant action for %s in the transcript",
    (error, title, detail) => {
      const agent = {
        error: new Error(error),
        events: [],
        messages: [message("turn-1:user", "Try this")],
        respond: async () => undefined,
        status: "error",
        view: emptySessionView(),
      } satisfies ConversationAgent;

      const markup = renderToStaticMarkup(
        <ChatConversation agent={agent} traceView="imessage" />
      );

      expect(markup).toContain("Try this");
      expect(markup).toContain(title);
      expect(markup).toContain(detail);
    }
  );
  it.each([true, false])(
    "renders the browser input question with freeform=%s",
    (allowFreeform) => {
      const liveViewUrl = "https://live.kernel.sh/browser/live/form";
      const agent = {
        error: undefined,
        events: [],
        status: "ready",
        respond: async () => undefined,
        view: viewOf([]),
        messages: [
          {
            id: "turn-1:assistant",
            role: "assistant",
            parts: [
              {
                type: "interaction",
                interactionId: "browser-question",
                status: "open",
                stepIndex: 0,
                turnId: "turn-1",
                request: {
                  kind: "question",
                  title: "브라우저 입력",
                  prompt: "필요한 정보를 입력해 주세요.\n\n" + liveViewUrl,
                  allowFreeform,
                  options: [{ id: "browser-input-done", label: "입력 완료" }],
                },
              },
            ],
          },
        ],
      } satisfies ConversationAgent;

      const markup = renderToStaticMarkup(
        <ChatConversation agent={agent} traceView="imessage" />
      );
      expect(markup).toContain('title="브라우저 직접 입력"');
      expect(markup).toContain(liveViewUrl + "?readOnly=true");
      expect(markup).toContain("입력 완료");
      expect(markup.includes('aria-label="채팅 답장"')).toBe(allowFreeform);
    }
  );

  it("shows a native question once alongside multiple delivered messages in the default view", () => {
    const events = [
      ...settledCall("ack-1", "send_message", {
        kind: "message",
        text: "First acknowledgment",
      }),
      ...settledCall("ack-2", "send_message", {
        kind: "message",
        text: "Second acknowledgment",
      }),
    ];
    const agent = {
      error: undefined,
      events,
      status: "ready",
      respond: async () => undefined,
      view: viewOf(events),
      messages: [
        {
          id: "turn-1:assistant",
          role: "assistant",
          parts: [
            {
              type: "interaction",
              interactionId: "question-1",
              status: "open",
              stepIndex: 0,
              turnId: "turn-1",
              request: {
                kind: "question",
                prompt: "Choose Alpha or Beta.",
                allowFreeform: true,
                options: [
                  { id: "a", label: "Alpha" },
                  { id: "b", label: "Beta" },
                ],
              },
            },
          ],
        },
      ],
    } satisfies ConversationAgent;
    const markup = renderToStaticMarkup(
      <ChatConversation agent={agent} traceView="imessage" />
    );
    expect(markup).toContain("First acknowledgment");
    expect(markup).toContain("Second acknowledgment");
    expect(markup.match(/Choose Alpha or Beta\./g)).toHaveLength(2); // Prompt text and radio-group label, rendered once.
    expect(markup).toContain("Alpha");
    expect(markup).toContain("Beta");
    expect(markup).toContain('type="submit"');
  });
});

function message(id: string, text: string): EveMessage {
  return {
    id,
    metadata: { status: "complete", turnId: id.split(":")[0] },
    parts: [{ state: "done", text, type: "text" }],
    role: "user",
  };
}

function settledCall(
  callId: string,
  name: string,
  output: JsonValue,
  {
    at,
    input = {},
    kind = "tool",
    turnId = "turn-1",
  }: {
    at?: string;
    input?: JsonValue;
    kind?: "agent" | "tool";
    turnId?: string;
  } = {}
) {
  const scope = { runId: `run_${callId}`, turnId };
  return [
    streamed(
      {
        data: { owner: { turnId: scope.turnId }, runId: scope.runId },
        scope,
        type: "model.requested",
      },
      at
    ),
    streamed(
      {
        data: {
          callId,
          capability: { kind, name },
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
        data: { callId, outcome: "completed", output },
        scope,
        type: "call.settled",
      },
      at
    ),
  ];
}

function delivery(name: string, text: string, at?: string) {
  return streamed(
    {
      data: { deliveryId: name, parts: [{ kind: "text", text }], turnId: name },
      scope: { turnId: name },
      type: "delivery.consumed",
    },
    at
  );
}

let nextLine = 0;

function streamed(
  fact: SessionEvent,
  at = "2026-08-27T20:00:00.000Z"
): SessionStreamEvent {
  const line = nextLine;
  nextLine += 1;
  return {
    ...fact,
    meta: {
      at,
      endOfLine: true,
      position: { index: 0, line },
    },
  };
}

function viewOf(events: readonly SessionStreamEvent[]) {
  return foldEvents(emptySessionView(), events);
}
