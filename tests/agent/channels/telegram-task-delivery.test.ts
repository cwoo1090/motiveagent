import type { readWorkspacePriceChart } from "@db/services/price-charts";
import { randomUUID } from "node:crypto";
import type { ScheduleToFn } from "eve/schedules";
import { prepareImageArtifactDelivery } from "@agent/lib/image-artifact/delivery";
import { recoverTelegramTasks } from "@agent/lib/recover-telegram-tasks";
import { admitTelegramResearchTask } from "@agent/lib/chat-task-dispatch";
import type { processPersonalMemoryCapture } from "@agent/lib/process-personal-memory";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  listPendingTelegramTaskDeliveries,
  listPendingTelegramTaskDispatches,
  claimTelegramTaskDelivery,
  confirmTelegramTaskDelivery,
  failTelegramTaskDelivery,
  getTelegramTaskAcknowledgementState,
  telegramTaskDeliveryParts,
} from "@db/services/telegram-task-delivery";
import { materializeResearchCapture } from "@db/services/personal-memory-captures";
import {
  deliverTelegramTaskAcknowledgement,
  deliverTelegramTaskResult,
} from "@agent/lib/telegram-task-delivery";
import { accessScopeForUser } from "@shared/identity/access-scope";

vi.mock(import("@db/services/price-charts"), async (original) => ({
  ...(await original()),
  readWorkspacePriceChart: vi.fn<typeof readWorkspacePriceChart>(
    async () => null
  ),
}));

vi.mock("@agent/lib/image-artifact/delivery", () => ({
  prepareImageArtifactDelivery: vi.fn<typeof prepareImageArtifactDelivery>(),
}));
vi.mock("@agent/lib/chat-task-dispatch", () => ({
  admitTelegramResearchTask: vi.fn<typeof admitTelegramResearchTask>(),
}));
vi.mock("@db/services/telegram-task-delivery", () => ({
  listPendingTelegramTaskDeliveries:
    vi.fn<typeof listPendingTelegramTaskDeliveries>(),
  listPendingTelegramTaskDispatches:
    vi.fn<typeof listPendingTelegramTaskDispatches>(),
  claimTelegramTaskDelivery: vi.fn<typeof claimTelegramTaskDelivery>(),
  confirmTelegramTaskDelivery: vi.fn<typeof confirmTelegramTaskDelivery>(),
  failTelegramTaskDelivery: vi.fn<typeof failTelegramTaskDelivery>(),
  getTelegramTaskAcknowledgementState:
    vi.fn<typeof getTelegramTaskAcknowledgementState>(),
  telegramTaskDeliveryParts: vi.fn<typeof telegramTaskDeliveryParts>(),
}));
vi.mock("@db/services/personal-memory-captures", () => ({
  materializeResearchCapture: vi.fn<typeof materializeResearchCapture>(),
}));
vi.mock("@agent/lib/process-personal-memory", () => ({
  processPersonalMemoryCapture: vi.fn<typeof processPersonalMemoryCapture>(),
}));

const scope = accessScopeForUser("telegram:123");
const taskId = "0dda2cca-4d27-4b26-a17b-df780b59cc0b";
const chartId = "e4543e6f-d102-4dc4-8084-637c27ae21bf";
const revision = 4;
const send = vi.fn<typeof fetch>();
type Claim = NonNullable<Awaited<ReturnType<typeof claimTelegramTaskDelivery>>>;
function part(phase: "ack" | "result", partIndex = 0): Claim {
  return {
    taskId,
    revision,
    phase,
    partIndex,
    claimId: randomUUID(),
    scope,
    chatSessionId: "parent-session",
    chatId: "123",
    topicId: 9,
    messageId: 120,
    conversationStart: 40,
    acknowledgement: "자료를 확인하고 이 질문에 답할게요.",
    status: phase === "ack" ? "running" : "completed",
    result: "확인한 결과예요.",
    chartId,
    comparisonImageId: null,
    followUp: "다른 기간도 볼까요?",
    workerSessionId: "worker-session",
  };
}
function accepted(messageId: number) {
  return Response.json({
    ok: true,
    result: { message_id: messageId, chat: { id: 123, type: "private" } },
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "999:synthetic");
  vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "https://charts.example");
  vi.stubGlobal("fetch", send);
  vi.mocked(telegramTaskDeliveryParts).mockImplementation(
    async (_claim, messages) => messages
  );
  vi.mocked(confirmTelegramTaskDelivery).mockResolvedValue(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("confirms the ACK to the original private chat, topic and message and recognizes a duplicate admission", async () => {
  const claim = part("ack");
  vi.mocked(claimTelegramTaskDelivery)
    .mockResolvedValueOnce(claim)
    .mockResolvedValueOnce(null);
  vi.mocked(getTelegramTaskAcknowledgementState).mockResolvedValueOnce(
    "delivered"
  );
  send.mockResolvedValueOnce(accepted(500));
  expect(
    await deliverTelegramTaskAcknowledgement(scope, taskId, revision)
  ).toBe("delivered");
  expect(
    await deliverTelegramTaskAcknowledgement(scope, taskId, revision)
  ).toBe("delivered");
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0]).toBe(
    "https://api.telegram.org/bot999:synthetic/sendChatAction"
  );
  await expect(
    new Response(send.mock.calls[0]?.[1]?.body).json()
  ).resolves.toEqual({
    chat_id: "123",
    message_thread_id: 9,
    reply_parameters: { message_id: 120, allow_sending_without_reply: false },
    text: claim.acknowledgement,
    link_preview_options: { is_disabled: true },
  });
  expect(confirmTelegramTaskDelivery).toHaveBeenCalledExactlyOnceWith(
    claim,
    500,
    true
  );
  expect(materializeResearchCapture).not.toHaveBeenCalled();
});

it("preserves the confirmed ACK when the result lookup fails before cron recovery", async () => {
  vi.mocked(claimTelegramTaskDelivery)
    .mockResolvedValueOnce(part("ack"))
    .mockRejectedValueOnce(new Error("DB connection interrupted"));
  send.mockResolvedValueOnce(accepted(500));
  expect(
    await deliverTelegramTaskAcknowledgement(scope, taskId, revision)
  ).toBe("delivered");
  expect(vi.mocked(claimTelegramTaskDelivery).mock.calls).toEqual([
    [scope, taskId, "ack", revision],
    [scope, taskId, "result", undefined],
  ]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0]).toBe(
    "https://api.telegram.org/bot999:synthetic/sendChatAction"
  );
  expect(failTelegramTaskDelivery).not.toHaveBeenCalled();
  expect(materializeResearchCapture).not.toHaveBeenCalled();
});

it.each(["suppressed", "uncertain"] as const)(
  "returns the persisted %s ACK on a repeated call without posting",
  async (state) => {
    vi.mocked(claimTelegramTaskDelivery).mockResolvedValueOnce(null);
    vi.mocked(getTelegramTaskAcknowledgementState).mockResolvedValueOnce(state);
    expect(
      await deliverTelegramTaskAcknowledgement(scope, taskId, revision)
    ).toBe(state);
    expect(getTelegramTaskAcknowledgementState).toHaveBeenCalledExactlyOnceWith(
      scope,
      taskId,
      revision
    );
    expect(send).not.toHaveBeenCalled();
    expect(claimTelegramTaskDelivery).toHaveBeenCalledExactlyOnceWith(
      scope,
      taskId,
      "ack",
      revision
    );
  }
);

it("delivers two source URLs in separate messages with individual previews", async () => {
  const urls = ["https://example.org/one", "https://example.org/two"];
  const body = "확인한 결과예요.";
  const result = `${body}\n\n**Key sources**\n\n${urls.join("\n")}`;
  for (const index of [0, 1, 2]) {
    vi.mocked(claimTelegramTaskDelivery).mockResolvedValueOnce({
      ...part("result", index),
      chartId: null,
      followUp: null,
      result,
    });
    send.mockResolvedValueOnce(accepted(501 + index));
  }
  expect(await deliverTelegramTaskResult(scope, taskId, revision)).toBe(
    "delivered"
  );
  await expect(
    Promise.all(
      send.mock.calls.map(([, init]) => new Response(init?.body).json())
    )
  ).resolves.toMatchObject([
    { text: body, link_preview_options: { is_disabled: true } },
    ...urls.map((url) => ({
      text: url,
      entities: [{ type: "url", offset: 0, length: url.length }],
      link_preview_options: { is_disabled: false, url },
    })),
  ]);
});

it("uses the frozen parts after a mid-result 429 even when a replayed ACK triggers recovery", async () => {
  const a = part("result"),
    b = part("result", 1),
    retry = part("result", 1);
  vi.mocked(claimTelegramTaskDelivery)
    .mockResolvedValueOnce(a)
    .mockResolvedValueOnce(b)
    .mockResolvedValueOnce(null) // The ACK was already confirmed.
    .mockResolvedValueOnce(retry);
  vi.mocked(getTelegramTaskAcknowledgementState).mockResolvedValueOnce(
    "delivered"
  );
  vi.mocked(telegramTaskDeliveryParts).mockResolvedValue([
    "첫 결과",
    "저장된 질문",
  ]);
  send
    .mockResolvedValueOnce(accepted(501))
    .mockResolvedValueOnce(
      Response.json(
        {
          ok: false,
          error_code: 429,
          parameters: { retry_after: 37 },
        },
        { status: 429 }
      )
    )
    .mockResolvedValueOnce(accepted(502));
  const start = Date.now();
  expect(await deliverTelegramTaskResult(scope, taskId, revision)).toBe(
    "pending"
  );
  expect(materializeResearchCapture).not.toHaveBeenCalled();
  expect(failTelegramTaskDelivery).toHaveBeenCalledWith(
    b,
    "retry",
    expect.any(Date)
  );
  expect(
    vi.mocked(failTelegramTaskDelivery).mock.calls[0]?.[2]?.getTime()
  ).toBeGreaterThanOrEqual(start + 37_000);
  expect(
    await deliverTelegramTaskAcknowledgement(scope, taskId, revision)
  ).toBe("delivered");
  const target = {
    link_preview_options: { is_disabled: true },
    chat_id: "123",
    message_thread_id: 9,
    reply_parameters: { message_id: 120, allow_sending_without_reply: false },
  };
  await expect(
    Promise.all(
      send.mock.calls.map(([, init]) => new Response(init?.body).json())
    )
  ).resolves.toEqual([
    {
      ...target,
      text: "첫 결과",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "차트 열기",
              web_app: {
                url: `https://charts.example/telegram/chart/${chartId}`,
              },
            },
          ],
        ],
      },
    },
    { ...target, text: "저장된 질문" },
    { ...target, text: "저장된 질문" },
  ]);
  expect(vi.mocked(confirmTelegramTaskDelivery).mock.calls).toEqual([
    [a, 501, false],
    [retry, 502, true],
  ]);
  expect(materializeResearchCapture).toHaveBeenCalledExactlyOnceWith(scope, {
    taskId,
    taskRevision: revision,
    workerSessionId: "worker-session",
  });
});

it.each(["network", "missing receipt", "permanent rejection"] as const)(
  "never blindly resends an ACK after %s",
  async (failure) => {
    const claim = part("ack");
    vi.mocked(claimTelegramTaskDelivery).mockResolvedValueOnce(claim);
    if (failure === "network")
      send.mockRejectedValueOnce(new Error("connection lost"));
    else if (failure === "missing receipt")
      send.mockResolvedValueOnce(Response.json({ ok: true, result: {} }));
    else
      send.mockResolvedValueOnce(
        Response.json({ ok: false, error_code: 403 }, { status: 403 })
      );
    const disposition =
      failure === "permanent rejection" ? "suppressed" : "uncertain";
    expect(
      await deliverTelegramTaskAcknowledgement(scope, taskId, revision)
    ).toBe(disposition);
    expect(send).toHaveBeenCalledOnce();
    expect(failTelegramTaskDelivery).toHaveBeenCalledWith(
      claim,
      disposition,
      undefined
    );
    expect(confirmTelegramTaskDelivery).not.toHaveBeenCalled();
  }
);

it("posts a research browser artifact under its worker scope and confirms the native receipt", async () => {
  const image = `![chart](/artifacts/${randomUUID()})`;
  const claim = {
    ...part("result"),
    result: `**결과**\n\n${image}`,
    chartId: null,
    followUp: null,
  };
  vi.mocked(claimTelegramTaskDelivery)
    .mockResolvedValueOnce(claim)
    .mockResolvedValueOnce({ ...claim, partIndex: 1 });
  vi.mocked(prepareImageArtifactDelivery).mockResolvedValue({
    text: "",
    files: [
      {
        data: Buffer.from("png"),
        filename: "chart.png",
        mimeType: "image/png",
      },
    ],
    failedArtifactIds: [],
  });
  send
    .mockResolvedValueOnce(accepted(501))
    .mockResolvedValueOnce(accepted(502));
  await deliverTelegramTaskResult(scope, taskId, revision);
  expect(telegramTaskDeliveryParts).toHaveBeenCalledWith(claim, [
    "**결과**",
    image,
  ]);
  expect(prepareImageArtifactDelivery).toHaveBeenCalledWith(image, {
    rootSessionId: claim.workerSessionId,
    scope,
  });
  expect(send.mock.calls[0]?.[0]).toContain("/sendMessage");
  expect(send.mock.calls[0]?.[1]?.body).toContain('"type":"bold"');
  expect(send.mock.calls[1]?.[0]).toContain("/sendPhoto");
  expect(send.mock.calls[1]?.[1]?.body).toBeInstanceOf(FormData);
  expect(confirmTelegramTaskDelivery).toHaveBeenLastCalledWith(
    expect.objectContaining({ partIndex: 1 }),
    502,
    true
  );
});

it("freezes Unicode-safe physical segments and stops when a later claim no longer has the active destination", async () => {
  const a = {
    ...part("result"),
    result: "x".repeat(4095) + "😀끝",
    followUp: null,
  };
  vi.mocked(claimTelegramTaskDelivery)
    .mockResolvedValueOnce(a)
    .mockResolvedValueOnce(null);
  send.mockResolvedValueOnce(accepted(502));
  await deliverTelegramTaskResult(scope, taskId, revision);
  expect(telegramTaskDeliveryParts).toHaveBeenCalledWith(a, [
    "x".repeat(4095),
    "😀끝",
  ]);
  expect(claimTelegramTaskDelivery).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledOnce();
  expect(materializeResearchCapture).not.toHaveBeenCalled();
});

it("recovers a confirmed ACK with no worker on a later tick, even when the outbound queue is empty", async () => {
  const to = vi.fn<ScheduleToFn>();
  vi.mocked(listPendingTelegramTaskDeliveries).mockResolvedValueOnce([]);
  vi.mocked(listPendingTelegramTaskDispatches).mockResolvedValueOnce([
    {
      taskId,
      revision,
      scope,
      chatSessionId: "parent-session",
      registeredAt: new Date(),
      dispatch: { prompt: "독립적인 리서치", calculationOnly: false },
    },
  ]);
  await recoverTelegramTasks(to);
  expect(admitTelegramResearchTask).toHaveBeenCalledExactlyOnceWith(
    to,
    scope,
    taskId,
    revision
  );
  expect(send).not.toHaveBeenCalled();
});
