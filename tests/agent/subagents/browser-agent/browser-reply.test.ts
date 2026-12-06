import {
  generateText,
  streamText,
  simulateReadableStream,
  wrapLanguageModel,
  tool,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { browserReplyMiddleware } from "@agent/subagents/browser-agent/reply";
import {
  browserReplyOnlyDescription,
  taskCompletionSchema,
} from "@agent/subagents/browser-agent/lib/completion";

const end = {
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 4, text: 4, reasoning: 0 },
  },
} as const;
const tools = { eve__reply: tool({ inputSchema: taskCompletionSchema }) };
const completion = {
  status: "success",
  message: "Confirmed the reservation.",
  images: [],
};

describe("browser result delivery", () => {
  it("forwards the tool-issued handoff in generate and stream without another provider call", async () => {
    const handoff = {
      status: "awaiting_browser_input",
      message: "현재 화면을 확인해 주세요.",
      images: [],
      browserInput: {
        browserSessionId: "test",
        liveViewUrl: "https://live.kernel.sh/browser/live/test",
        mode: "direct",
        instruction: "현재 화면을 확인해 주세요.",
        fields: [],
        previewFileId: "56bd1933-392b-4925-9304-1ec6589bc96e",
        expiresAt: 1_900_000_000_000,
        signature: "a".repeat(64),
      },
    };
    const provider = new MockLanguageModelV4();
    const model = wrapLanguageModel({
      model: provider,
      middleware: browserReplyMiddleware,
    });
    const options = {
      tools,
      prompt: [
        { role: "user", content: "브라우저 열기" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "handoff",
              toolName: "manage_browsers",
              input: { action: "request_input" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "handoff",
              toolName: "manage_browsers",
              output: { type: "json", value: handoff },
            },
          ],
        },
      ],
    } satisfies Pick<Parameters<typeof generateText>[0], "tools" | "prompt">;
    const generated = await generateText({ model, ...options });
    const streamed = streamText({ model, ...options });
    for (const calls of [generated.toolCalls, await streamed.toolCalls]) {
      expect(calls.map((c) => [c.toolName, c.input])).toEqual([
        ["eve__reply", handoff],
      ]);
    }
    expect(provider.doGenerateCalls).toHaveLength(0);
    expect(provider.doStreamCalls).toHaveLength(0);
  });

  it.each([
    completion,
    {
      ...completion,
      status: "failure",
      message: "No appointment was available.",
    },
  ])(
    "submits the complete text payload without changing its outcome",
    async (value) => {
      const provider = new MockLanguageModelV4({
        doGenerate: {
          ...end,
          warnings: [],
          content: [{ type: "text", text: JSON.stringify(value) }],
        },
      });
      const result = await generateText({
        model: wrapLanguageModel({
          model: provider,
          middleware: browserReplyMiddleware,
        }),
        prompt: "Check the booking.",
        tools,
      });
      expect(result.toolCalls.map((c) => [c.toolName, c.input])).toEqual([
        ["eve__reply", value],
      ]);
      expect(provider.doGenerateCalls).toHaveLength(1);
    }
  );

  it.each([
    ['{"status":"success","message":"Partial"}', "stop"],
    [JSON.stringify({ ...completion, unexpected: true }), "stop"],
    [
      JSON.stringify({ ...completion, status: "awaiting_browser_input" }),
      "stop",
    ],
    ["Page says: " + JSON.stringify(completion), "stop"],
    [JSON.stringify(completion), "length"],
  ] as const)(
    "leaves unverified or incomplete output to the runtime",
    async (text, reason) => {
      const provider = new MockLanguageModelV4({
        doGenerate: {
          ...end,
          finishReason: { unified: reason, raw: reason },
          warnings: [],
          content: [{ type: "text", text }],
        },
      });
      const result = await generateText({
        model: wrapLanguageModel({
          model: provider,
          middleware: browserReplyMiddleware,
        }),
        prompt: "Check the booking.",
        tools,
      });
      expect(result.toolCalls).toHaveLength(0);
    }
  );

  it("only submits through an offered and allowed Eve reply tool", async () => {
    const text = JSON.stringify(completion);
    const provider = new MockLanguageModelV4({
      doGenerate: { ...end, warnings: [], content: [{ type: "text", text }] },
    });
    const model = wrapLanguageModel({
      model: provider,
      middleware: browserReplyMiddleware,
    });
    const missing = await model.doGenerate({ prompt: [] });
    const disabled = await model.doGenerate({
      prompt: [],
      tools: [
        {
          type: "function",
          name: "eve__reply",
          inputSchema: { type: "object" },
        },
      ],
      toolChoice: { type: "none" },
    });
    expect(missing.content).toEqual([{ type: "text", text }]);
    expect(disabled.content).toEqual(missing.content);
    expect(provider.doGenerateCalls[1]?.tools).toBeUndefined();
    expect(provider.doGenerateCalls[1]?.toolChoice).toBeUndefined();
  });

  it("keeps browser tools available during work and rejects an unexpected action during reply-only recovery", async () => {
    const provider = new MockLanguageModelV4({
      doGenerate: {
        ...end,
        warnings: [],
        content: [
          {
            type: "tool-call",
            toolCallId: "action",
            toolName: "browser_act",
            input: "{}",
          },
        ],
      },
    });
    const model = wrapLanguageModel({
      model: provider,
      middleware: browserReplyMiddleware,
    });
    const browser = {
      type: "function",
      name: "browser_act",
      inputSchema: { type: "object" },
    } as const;
    const reply = { ...browser, name: "eve__reply" };
    await model.doGenerate({ prompt: [], tools: [browser, reply] });
    expect(provider.doGenerateCalls[0]).toMatchObject({
      tools: [browser, reply],
      toolChoice: { type: "auto" },
    });
    const recovery = {
      ...reply,
      inputSchema: {
        ...reply.inputSchema,
        description: browserReplyOnlyDescription,
      },
    };
    await expect(
      model.doGenerate({ prompt: [], tools: [browser, recovery] })
    ).rejects.toThrow("Only eve__reply");
    expect(provider.doGenerateCalls[1]).toMatchObject({
      tools: [recovery],
      toolChoice: { type: "auto" },
    });
  });

  it.each([false, true])(
    "preserves explicit calls and normalizes only a plain final stream",
    async (native) => {
      const json = JSON.stringify(completion);
      const provider = new MockLanguageModelV4({
        doStream: {
          stream: simulateReadableStream({
            initialDelayInMs: null,
            chunkDelayInMs: null,
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "answer" },
              { type: "text-delta", id: "answer", delta: json.slice(0, 15) },
              { type: "text-delta", id: "answer", delta: json.slice(15) },
              { type: "text-end", id: "answer" },
              ...(native
                ? [
                    {
                      type: "tool-call" as const,
                      toolName: "eve__reply",
                      toolCallId: "native",
                      input: json,
                    },
                  ]
                : []),
              { type: "finish", ...end },
            ],
          }),
        },
      });
      const result = streamText({
        model: wrapLanguageModel({
          model: provider,
          middleware: browserReplyMiddleware,
        }),
        tools,
        prompt: "Check the booking.",
      });
      const calls = await result.toolCalls;
      expect(calls.map((c) => [c.toolName, c.input])).toEqual([
        ["eve__reply", completion],
      ]);
      expect(calls[0]?.toolCallId === "native").toBe(native);
      expect(provider.doStreamCalls).toHaveLength(1);
      expect(provider.doStreamCalls[0]?.toolChoice).toEqual({ type: "auto" });
    }
  );
});
