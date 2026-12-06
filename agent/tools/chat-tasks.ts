import {
  reviseTelegramTask,
  telegramTaskResultConfirmed,
} from "@db/services/telegram-task-delivery";
import { recentChatTaskContext } from "@db/services/chat-tasks";
import { createHash } from "node:crypto";
import { readTaskAnalysisForHandoff } from "@db/services/analysis-snapshots";
import {
  defineDynamic,
  defineTool,
  toolOutput,
  type DynamicContext,
  type ToolContext,
} from "eve/tools";
import { z } from "zod";
import {
  admitTelegramResearchTask,
  sendChatTaskWorker,
} from "@agent/lib/chat-task-dispatch";
import { deliverTelegramTaskAcknowledgement } from "@agent/lib/telegram-task-delivery";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { cancelChatTaskTool } from "@agent/lib/cancel-chat-task";
import { stopChatTaskWorker } from "@shared/environment/internal-agent-request";
import { chatTaskOrigin } from "@agent/lib/chat-task-origin";
import { onDemandInChat } from "@agent/lib/chat-tools";
import { isMotiveChatChannel } from "@shared/chat/channel";
import { hasWebChatResearch } from "@agent/lib/has-webchat-research";
import { resolveModeValue } from "@agent/lib/mode";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import type { ChatTaskMemoryHandoff } from "@shared/personal-memory/schema";
import {
  calculationOnlySchema,
  chatProgressTextSchema,
  chatTaskUpdateAcknowledgementSchema,
  comparisonScopeSchema,
  type ComparisonScope,
  chatTaskGroupHandoffInputSchema,
  chatTaskGroupReceiptSchema,
  chatTaskHandoffInputSchema,
  immediateAnswerInputSchema,
  telegramTaskHandoffReceiptSchema,
} from "@shared/chat/message-delivery";
import {
  createChatTask,
  failChatTaskDispatch,
  finishChatTask,
  getChatTaskContext,
  hasDispatchedChatTask,
  reviseChatTask,
  setChatTaskSession,
} from "@db/services/chat-tasks";

function defineImmediateAnswer({ id, auth }: DynamicContext["session"]) {
  return defineTool({
    description:
      "For a request with independent quick and research parts, send the complete quick answer first. Call start-chat-task for a single assignment, or start-chat-tasks for separate assignments, in the same response. For a standalone answer, use send_message.",
    inputSchema: immediateAnswerInputSchema,
    execute({ text }, context) {
      const origin = requireTaskOrigin(context);
      return {
        text,
        originMessageId: origin.messageId,
        revision: origin.revision,
      };
    },
    // Eve checks this after all sibling calls settle, including on replay.
    endsTurn: ({ originMessageId, revision }) =>
      !!auth.current &&
      hasDispatchedChatTask(
        scopeFromPrincipal(auth.current),
        id,
        originMessageId,
        revision
      ),
    toModelOutput() {
      return toolOutput.text(
        "The immediate answer was submitted. If the research has not been handed off yet, call start-chat-task for one research result or start-chat-tasks for separate results."
      );
    },
  });
}

const startChatTask = defineTool({
  description:
    "Start one background investigation or dataset calculation. Call this first when the answer requires reconciling competing claims across independent sources or resolving a consequential uncertainty through separate evidence. Use it as soon as the assignment is clear. Acknowledge briefly. Omit assignment and title for a standalone request from one text message. When several messages join the turn, supply the complete assignment for the selected task. For a mixed request send any ready answer via send-immediate-answer in the same step, then delegate the remaining assignment. Use send_message for a direct answer and watches_create with kind schedule for timed work.",
  endsTurn: () => true,
  inputSchema: chatTaskHandoffInputSchema,
  async execute(input, context) {
    const origin = requireTaskOrigin(context);
    const work = prepareSingleAssignment(input, origin);
    if (context.channel.kind === "channel:telegram")
      return startTelegramAssignment(
        context,
        work,
        input.acknowledgement,
        input.calculation_only === true
      );
    const started = await startAssignment(
      context,
      origin,
      taskScope(context),
      work,
      // Previously authored title-only calls delegated the full original message.
      !input.assignment && input.title ? undefined : assignmentKey(work),
      true,
      input.calculation_only === true
    );
    if (started.error) throw started.error.cause;
    return started.receipt;
  },
});

async function startTelegramAssignment(
  context: ToolContext,
  work: Assignment,
  acknowledgement: string,
  calculationOnly: boolean,
  taskKey?: string
) {
  const principal = invitedTelegramPrincipal(context);
  const origin = requireTaskOrigin(context);
  if (
    !origin.telegram ||
    !principal ||
    principal.principalId !== `telegram:${origin.telegram.chatId}` ||
    origin.telegram.sessionId !== context.session.id
  )
    throw new Error(
      "This Telegram task requires an authenticated originating private message."
    );

  const scope = scopeFromPrincipal(principal);
  const { chatId, topicId, messageId, conversationStart } = origin.telegram;
  const previous = work.reuse_task_id
    ? await previousAnalysis(scope, context.session.id, work.reuse_task_id)
    : undefined;
  const task = await createChatTask(
    scope,
    {
      chatSessionId: context.session.id,
      originMessageId: origin.messageId,
      originText: origin.text.slice(0, 400),
      revision: origin.revision,
      title: work.title,
      taskKey,
      memoryHandoff: memoryHandoff(
        origin,
        context.session.id,
        work.assignment === origin.text
          ? work.assignment
          : `${origin.text}\n${work.assignment}`
      ),
    },
    {
      chatId,
      topicId,
      messageId,
      conversationStart,
      acknowledgement,
      dispatch: {
        prompt: workerPrompt(work, previous),
        comparisonScope: work.sourceComparison,
        calculationOnly: calculationOnly,
      },
    }
  );
  // Both operations use the same durable registration. Telegram gates result
  // delivery on the ACK receipt, while Eve deduplicates admission by task and revision.
  const [ack] = await Promise.all([
    deliverTelegramTaskAcknowledgement(scope, task.id, task.revision).catch(
      () => {
        console.warn(
          "[telegram-research] acknowledgement state needs recovery"
        );
        return "pending" as const;
      }
    ),
    admitTelegramResearchTask(context.to, scope, task.id, task.revision).catch(
      () => {
        console.warn("[telegram-research] worker admission needs recovery");
      }
    ),
  ]);
  // A suppressed ACK can race a successful worker start. The durable route
  // already owns this turn; a second foreground reply could reach a stale chat.
  if (ack === "suppressed") return { status: "ack_suppressed" as const };
  if (ack === "uncertain") return { status: "ack_uncertain" as const };
  if (ack === "pending") return { status: "ack_pending" as const };
  return { status: "acknowledged" as const };
}

const listChatTasksTool = defineTool({
  description:
    "List this conversation's current research tasks and recent results. Use the exact task ID to read, update, or cancel a task.",
  inputSchema: z.strictObject({}),
  async execute(_input, context) {
    return (
      await recentChatTaskContext(taskScope(context), context.session.id)
    ).map(({ taskId, title, status }) => ({ taskId, title, status }));
  },
});

function prepareSingleAssignment(
  input: Pick<
    z.infer<typeof chatTaskHandoffInputSchema>,
    "assignment" | "title" | "context" | "sourceComparison" | "reuse_task_id"
  >,
  origin: ReturnType<typeof requireTaskOrigin>
) {
  if (!input.assignment && origin.hasEarlierInput)
    throw new Error(
      "Provide the complete assignment, including the user's follow-up."
    );
  if (!input.assignment && (origin.hasFiles || origin.text === "첨부 파일"))
    throw new Error(
      "Provide an explicit assignment with the relevant details from the attachments."
    );
  if (!input.assignment && !input.title && origin.text.length > 8_000)
    throw new Error(
      "Supply a concise text assignment describing the requested work."
    );
  const assignment = input.assignment ?? origin.text;
  return {
    assignment,
    title: input.title ?? titleFromAssignment(assignment),
    context: input.context,
    sourceComparison: input.sourceComparison,
    reuse_task_id: input.reuse_task_id,
  };
}

function workerPrompt(
  work: Assignment,
  previous?: Awaited<ReturnType<typeof previousAnalysis>>
) {
  return `Complete the assignment below.\n${JSON.stringify({ assignment: work.assignment, context: work.context, previous_analysis: previous })}`;
}

type Assignment = z.infer<
  typeof chatTaskGroupHandoffInputSchema
>["assignments"][number];

function assignmentKey(work: Assignment) {
  // Title, tool-call ID and sibling order can change when a handoff is replayed.
  const parts = [work.assignment, work.context ?? ""].map((value) =>
    value.normalize("NFC").trim().replaceAll(/\s+/gu, " ")
  );
  if (work.reuse_task_id) parts.push(work.reuse_task_id);
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const startChatTasks = defineTool({
  description:
    "Start independent research assignments from one user message in one call. Each worker replies to the original request as soon as it finishes. Give each a distinct short title and its standalone assignment, in the user's wording. Use start-chat-task for a comparison or synthesis that needs one joint answer. Send any independent quick answer with send-immediate-answer in the same step.",
  inputSchema: chatTaskGroupHandoffInputSchema,
  outputSchema: z.strictObject({
    tasks: z
      .array(
        z.union([
          chatTaskGroupReceiptSchema.shape.tasks.element,
          z.strictObject({
            title: z.string(),
            status: telegramTaskHandoffReceiptSchema.shape.status.or(
              z.literal("not_started")
            ),
          }),
        ])
      )
      .min(1),
  }),
  endsTurn: ({ tasks }) =>
    tasks.every(
      (task) =>
        !("taskId" in task) || (task.taskId !== null && !task.retryAction)
    ) &&
    tasks.some((task) =>
      "taskId" in task
        ? task.status === "running" || task.status === "completed"
        : task.status !== "not_started"
    ),
  async execute({ assignments, acknowledgement }, context) {
    const origin = requireTaskOrigin(context);
    const scope = taskScope(context);
    const distinct = new Map(
      assignments.map((work) => [assignmentKey(work), work])
    );
    if (distinct.size !== assignments.length)
      throw new Error("Give each independent worker a different assignment.");
    // Wait only for admission receipts. Each worker delivers its own result.
    const tasks = await Promise.all(
      Array.from(distinct, async ([key, work], index) => {
        const telegram = context.channel.kind === "channel:telegram";
        try {
          if (telegram) {
            const ack =
              index === 0
                ? acknowledgement + "\n" + work.title
                : "추가 조사: " + work.title;
            const receipt = await startTelegramAssignment(
              context,
              work,
              ack,
              false,
              key
            );
            return { title: work.title, ...receipt };
          }
          const started = await startAssignment(
            context,
            origin,
            scope,
            work,
            key,
            false
          );
          if (started.error && started.receipt.status === "cancelled") {
            return { ...started.receipt, retryAction: "stop_worker" as const };
          }
          if (started.error && started.receipt.status === "running") {
            return {
              ...started.receipt,
              retryAction: "confirm_handoff" as const,
            };
          }
          return started.receipt;
        } catch {
          if (telegram)
            return { title: work.title, status: "not_started" as const };
          return { taskId: null, title: work.title, status: "failed" as const };
        }
      })
    );
    return { tasks };
  },
});

// An explicit same-data follow-up can start its calculation on the first
// worker step. Keep large artifacts in storage and send an exact lookup ID.
async function previousAnalysis(
  scope: ReturnType<typeof taskScope>,
  chatSessionId: string,
  taskId: string
) {
  const snapshot = await readTaskAnalysisForHandoff(
    scope,
    chatSessionId,
    taskId
  );
  if (!snapshot) return { task_id: taskId };
  const reference = { task_id: taskId, snapshot_id: snapshot.id };
  const inputs = {
    ...reference,
    saved_at: snapshot.createdAt,
    code: snapshot.code,
    files: snapshot.files,
    sources: snapshot.sources,
  };
  const withResult = { ...inputs, result: snapshot.result };
  // The result can contain many rows. The actual script and input manifest
  // take priority; send every input field intact or let the worker inspect it.
  const byteLimit = 8 * 1024;
  if (Buffer.byteLength(JSON.stringify(withResult)) <= byteLimit)
    return withResult;
  if (Buffer.byteLength(JSON.stringify(inputs)) <= byteLimit) return inputs;
  return reference;
}

async function startAssignment(
  context: ToolContext,
  origin: ReturnType<typeof requireTaskOrigin>,
  scope: ReturnType<typeof taskScope>,
  work: Assignment,
  taskKey: string | undefined,
  singleAssignment: boolean,
  calculationOnly = false
) {
  const task = await createChatTask(scope, {
    chatSessionId: context.session.id,
    originMessageId: origin.messageId,
    originText: origin.text.slice(0, 400),
    revision: origin.revision,
    title: work.title,
    taskKey,
    memoryHandoff: memoryHandoff(
      origin,
      context.session.id,
      singleAssignment && work.assignment !== origin.text
        ? `${origin.text}\n${work.assignment}`
        : work.assignment
    ),
  });
  let status = task.status;
  let error: { cause: unknown } | undefined;
  if (
    task.status === "running" &&
    task.revision === origin.revision &&
    !task.workerSessionId
  ) {
    status = "failed";
    try {
      const reuse = work.reuse_task_id;
      const previous = reuse
        ? await previousAnalysis(scope, context.session.id, reuse).catch(
            () => ({ task_id: reuse })
          )
        : undefined;
      const workerSessionId = await admitChatTask(
        context,
        task.id,
        task.revision,
        workerPrompt(work, previous),
        scope,
        "queue",
        work.sourceComparison,
        calculationOnly
      );
      // The worker is running even if storing its session ID must be retried.
      status = "running";
      status = await bindChatTask(task.id, workerSessionId, task.revision);
      if (status === "cancelled") await stopChatTaskWorker(task.id);
    } catch (cause) {
      error = { cause };
    }
  }
  return { receipt: { taskId: task.id, title: task.title, status }, error };
}

function memoryHandoff(
  origin: ReturnType<typeof requireTaskOrigin> | null,
  sessionId: string,
  query: string
): ChatTaskMemoryHandoff | null {
  if (!origin?.memorySource) return null;
  return {
    query: query.slice(0, 1_200),
    userSource: {
      kind: "user_message",
      ...origin.memorySource,
      sessionId,
      text: origin.text,
    },
  };
}

function titleFromAssignment(assignment: string) {
  const title = assignment.trim().replaceAll(/\s+/gu, " ");
  if (title.length <= 100) return title;
  const boundary = new Intl.Segmenter().segment(title).containing(99);
  return `${title.slice(0, boundary?.index ?? 99).trimEnd()}…`;
}

const updateChatTask = defineTool({
  description:
    "Apply the user's correction or addition to one identified running research task. Use its actual taskId from the reply context or list-chat-tasks. An acknowledgement confirms a meaningful scope change while the worker continues and completes your response to that update. Handle independent questions separately.",
  endsTurn: (output) =>
    chatTaskUpdateAcknowledgementSchema.safeParse(output).success,
  inputSchema: z.strictObject({
    taskId: z.uuid(),
    acknowledgement: chatProgressTextSchema
      .optional()
      .describe(
        "When this update is the whole response and the revised work will take time, give a short sentence about what you will change or add. The user sees it when the worker accepts the change."
      ),
    calculation_only: calculationOnlySchema,
    comparisonScope: z
      .union([comparisonScopeSchema, z.literal("none")])
      .optional()
      .describe(
        "Omit to preserve the active comparison scope. Send the complete replacement when subjects, periods or requested reasons change; use none only when the revised assignment is no longer a source comparison."
      ),
    prompt: z.string().trim().min(1).max(8_000),
  }),
  async execute(
    { taskId, prompt, comparisonScope, calculation_only, acknowledgement },
    context
  ) {
    const scope = taskScope(context);
    const origin = requireTaskOrigin(context);
    const update = {
      prompt: `User's update to this task: ${prompt}`,
      calculationOnly: calculation_only === true,
      comparisonScope: comparisonScope ?? ("inherit" as const),
    };
    const handoff = memoryHandoff(origin, context.session.id, prompt);
    if (context.channel.kind === "channel:telegram") {
      if (!invitedTelegramPrincipal(context))
        throw new Error("An invited Telegram user is required.");
      const result = await reviseTelegramTask(
        scope,
        context.session.id,
        taskId,
        origin.revision,
        update,
        handoff
      );
      if (!result) return { status: "not_running" as const };
      await admitTelegramResearchTask(
        context.to,
        scope,
        taskId,
        result.revision
      );
      return {
        taskId,
        title: result.title,
        status: "running" as const,
        ...(acknowledgement && { acknowledgement }),
      };
    }
    const task = await reviseChatTask(
      scope,
      context.session.id,
      taskId,
      origin.revision,
      memoryHandoff(origin, context.session.id, `${origin.text}\n${prompt}`)
    );
    if (!task) return { status: "not_running" as const };
    const workerSessionId = await admitChatTask(
      context,
      task.id,
      task.revision,
      update.prompt,
      scope,
      "steer",
      update.comparisonScope,
      update.calculationOnly
    );
    const status = await bindChatTask(
      task.id,
      workerSessionId,
      task.revision,
      task.workerSessionId ?? undefined
    );
    if (status === "cancelled") await stopChatTaskWorker(task.id);
    return {
      taskId: task.id,
      title: task.title,
      status,
      ...(status === "running" && acknowledgement && { acknowledgement }),
    };
  },
});

const readChatTask = defineTool({
  description:
    "Get current status, the saved research answer and its delivered chart ID if present. Use nextOffset only if returned.",
  inputSchema: z.strictObject({
    taskId: z.uuid(),
    offset: z.number().int().min(0).optional(),
  }),
  async execute({ taskId, offset = 0 }, context) {
    const task = await getChatTaskContext(
      taskScope(context),
      context.session.id,
      taskId
    );
    if (!task) return { status: "not_found" as const };
    if (
      context.channel.kind === "channel:telegram" &&
      task.status === "completed" &&
      !(await telegramTaskResultConfirmed(
        taskScope(context),
        context.session.id,
        taskId
      ))
    )
      return { taskId, status: "awaiting_delivery" as const };
    const result = task.result ?? "";
    const end = offset + 20_000;
    return {
      taskId: task.taskId,
      status: task.status,
      ...(task.status === "completed" &&
        task.chartId && { chartId: task.chartId }),
      result: result.slice(offset, end),
      nextOffset: end < result.length ? end : null,
      followUp: task.followUp,
    };
  },
});

export default defineDynamic((context) => {
  if (
    !isMotiveChatChannel(context.channel.kind) ||
    (context.channel.kind === "channel:telegram" &&
      !invitedTelegramPrincipal(context))
  )
    return null;
  const hasResearch = hasWebChatResearch(context);
  return resolveModeValue(context, {
    interactive: {
      "send-immediate-answer": onDemandInChat(
        context,
        defineImmediateAnswer(context.session)
      ),
      "start-chat-task": startChatTask,
      "start-chat-tasks": onDemandInChat(context, startChatTasks),
      "list-chat-tasks": onDemandInChat(context, listChatTasksTool),
      "read-chat-task": hasResearch
        ? readChatTask
        : onDemandInChat(context, readChatTask),
      "cancel-chat-task": hasResearch
        ? cancelChatTaskTool
        : onDemandInChat(context, cancelChatTaskTool),
      "update-chat-task": hasResearch
        ? updateChatTask
        : onDemandInChat(context, updateChatTask),
    },
  });
});

function requireTaskOrigin(context: ToolContext) {
  const origin = chatTaskOrigin.get();
  if (origin?.turnId !== context.session.turn.id)
    throw new Error("An originating user message is required.");
  return {
    ...origin,
    revision: origin.revision ?? context.session.turn.sequence,
  };
}

function taskScope(context: ToolContext) {
  const caller = context.session.auth.current;
  if (!caller) throw new Error("An authenticated user is required.");
  return scopeFromPrincipal(caller);
}

async function admitChatTask(
  context: ToolContext,
  taskId: string,
  revision: number,
  prompt: string,
  scope: ReturnType<typeof taskScope>,
  turnPolicy: "queue" | "steer",
  comparisonScope: ComparisonScope | "none" | "inherit" | undefined,
  calculationOnly: boolean
) {
  try {
    return await sendChatTaskWorker(context.to, {
      scope,
      taskId,
      revision,
      conversationChannel: "eve",
      turnPolicy,
      prompt,
      comparisonScope,
      calculationOnly,
    });
  } catch (cause) {
    if (turnPolicy === "queue") {
      await failChatTaskDispatch(taskId, revision);
    } else {
      await finishChatTask(taskId, revision, "failed", null);
    }
    throw cause;
  }
}

async function bindChatTask(
  taskId: string,
  workerSessionId: string,
  revision: number,
  previousId?: string
) {
  // Repeating the binding does not send the assignment to the worker again.
  const bind = () =>
    setChatTaskSession(taskId, workerSessionId, {
      revision,
      ...(previousId && { previousId }),
    });
  const status = await bind().catch(bind);
  if (!status) throw new Error("The chat task no longer owns this worker.");
  return status;
}
