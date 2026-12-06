import { z } from "zod";
import { isoDateInput } from "../market-data/iso-date.ts";

const replyReferenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("current") }),
  z.strictObject({ id: z.string().min(1), kind: z.literal("task") }),
  z.strictObject({ id: z.uuid(), kind: z.literal("automation") }),
]);

export type ReplyReference = z.infer<typeof replyReferenceSchema>;

const attachmentSchema = z.object({
  kind: z.enum(["image", "video", "audio", "file"]),
  mimeType: z.string().min(1).max(200).optional(),
  name: z.string().min(1).max(180).optional(),
  url: z.url().refine((url) => new URL(url).protocol === "https:", {
    message: "Attachments must use HTTPS.",
  }),
});

const nativeLinkSchema = z
  .url()
  .max(2048)
  .refine((url) => new URL(url).protocol === "https:", {
    message: "Native links must use HTTPS.",
  });

const messagePurposeSchema = z.enum(["progress", "final"]);
export type ChatMessagePurpose = z.infer<typeof messagePurposeSchema>;
export const chatProgressTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\r\n]+$/u);

export const chatTaskUpdateAcknowledgementSchema = z.object({
  status: z.literal("running"),
  acknowledgement: chatProgressTextSchema,
});

const answerTextSchema = z.string().trim().min(1).max(20_000);
export const keySourcesSchema = z
  .array(z.url({ protocol: /^https?$/u }).max(2048))
  .min(1)
  .max(2)
  .describe(
    "Original public URLs used in the answer. Each URL gets a separate message after the body. Supply one URL by default and a second only for another key claim or figure. Omit when no external source was used or the user prefers no links. Follow any requested source count or format."
  );
export const optionalChartIdSchema = z
  .uuidv4()
  .lowercase()
  .optional()
  .describe(
    "Attach the intended chart_ready id from create_price_chart or annotate_price_chart for this request."
  );
export const immediateAnswerInputSchema = z.strictObject({
  text: answerTextSchema,
});
const taskTitle = z.string().trim().min(1).max(100);
const taskAssignment = z.string().trim().min(1).max(8_000);
const taskContext = z
  .string()
  .trim()
  .min(1)
  .max(600)
  .optional()
  .describe(
    "Relevant references, constraints, and any user-stated reason for asking that changes the answer or follow-up."
  );
const requestedPeriod = z
  .union([
    z
      .string()
      .regex(
        /^(?:[QMYH]-(?:0|[1-9]\d{0,3})|\d{4}(?:-Q[1-4]|-H[12]|-(?:0[1-9]|1[0-2]))?)$/u
      ),
    isoDateInput,
  ])
  .describe(
    "Exact fiscal YYYY-Qn, YYYY-Hn, YYYY-MM, YYYY, or ISO date. For relative reporting periods use Q-0, Q-1 (latest and preceding quarter), similarly M/Y/H for months/years/half-years."
  );

export const comparisonScopeSchema = z.strictObject({
  subjects: z
    .array(
      z.strictObject({
        subject: z
          .string()
          .trim()
          .min(1)
          .regex(/^[^\r\n]+$/u),
        periods: z
          .array(requestedPeriod)
          .min(1)
          .refine(
            (periods) => new Set(periods).size === periods.length,
            "Specify each requested period once per subject."
          ),
      })
    )
    .min(1)
    .refine((subjects) => {
      const keys = subjects.map(({ subject }) =>
        subject.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ")
      );
      return new Set(keys).size === keys.length;
    }, "Specify each subject once."),
  includeDrivers: z
    .boolean()
    .optional()
    .describe("True if the user asked for reasons or causes."),
});

export type ComparisonScope = z.infer<typeof comparisonScopeSchema>;

// Older persisted tasks carry the metric formerly used for application-side arithmetic.
export const storedComparisonScopeSchema = comparisonScopeSchema.extend({
  percentagePointMetric: z.string().optional(),
});

const taskSourceComparison = comparisonScopeSchema
  .optional()
  .describe(
    "Use when the user wants the published figures themselves in the answer. List the requested subjects and periods, using relative periods when needed. For a computed difference or ratio and its source links alone, omit this field and set calculation_only on the single task. Use both when published figures and a calculation are requested."
  );
const taskAcknowledgement = chatProgressTextSchema.describe(
  "One short, friendly sentence saying what you'll look into. In Korean, use conversational 해요체."
);

const reuseTask = z
  .uuid()
  .optional()
  .describe(
    "For a same-data calculation follow-up, supply the clearly identified prior completed task ID from this chat. Omit for fresh data, a new question, or an ambiguous reference."
  );
const groupAssignment = z.strictObject({
  reuse_task_id: reuseTask,
  title: taskTitle.describe(
    "Short, distinctive user-facing title for this assignment."
  ),
  assignment: taskAssignment.describe(
    "One self-contained assignment whose result can be delivered independently."
  ),
  context: taskContext,
  sourceComparison: taskSourceComparison,
});
const historicalComparison = z
  .union([storedComparisonScopeSchema, z.boolean()])
  .optional();
const groupFields = { acknowledgement: taskAcknowledgement };
export const chatTaskGroupHandoffInputSchema = z.strictObject({
  ...groupFields,
  assignments: z
    .array(groupAssignment)
    .min(2)
    .describe(
      "The separate assignments in the user's wording. Reuse the same assignments and context on retry."
    ),
});
export const chatTaskGroupHandoffHistorySchema = z.strictObject({
  ...groupFields,
  assignments: z
    .array(groupAssignment.extend({ sourceComparison: historicalComparison }))
    .min(2),
});

export const chatTaskGroupReceiptSchema = z.object({
  tasks: z
    .array(
      z.object({
        taskId: z.string().min(1).nullable(),
        title: taskTitle,
        status: z.enum(["running", "completed", "failed", "cancelled"]),
        retryAction: z
          .enum(["confirm_handoff", "stop_worker"])
          .optional()
          .describe(
            "For confirm_handoff, repeat the unchanged assignment to confirm its admitted worker. For stop_worker, retry cancel-chat-task for that task ID."
          ),
      })
    )
    .min(1),
});

export const telegramTaskHandoffReceiptSchema = z.object({
  status: z.enum([
    "acknowledged",
    "ack_pending",
    "ack_uncertain",
    "ack_suppressed",
  ]),
});

export const calculationOnlySchema = z
  .boolean()
  .optional()
  .describe(
    "True for a well-defined numerical calculation or table summary, including finding and citing the original inputs. For a computed comparison and source links alone, set only this flag. Omit for explanations, forecasts, conflicting evidence or mixed/unclear work."
  );

export const chatTaskHandoffHistorySchema = z
  .strictObject({
    immediateAnswer: answerTextSchema
      .optional()
      .describe(
        "Legacy combined handoff. Omit this field on new calls and send any independent answer first with send-immediate-answer."
      ),
    sourceComparison: historicalComparison,
    calculation_only: calculationOnlySchema,
    reuse_task_id: reuseTask,
    acknowledgement: taskAcknowledgement,
    assignment: taskAssignment
      .optional()
      .describe(
        "Omit to forward the user's complete standalone text request verbatim. Supply only the remaining assignment when part has already been answered, or when the worker needs a narrower task."
      ),
    context: taskContext,
    title: taskTitle
      .optional()
      .describe("Omit when supplying an assignment, which provides the title."),
  })
  .refine(
    ({ assignment, immediateAnswer }) =>
      assignment !== undefined || immediateAnswer === undefined,
    {
      path: ["assignment"],
      message: "Specify the remaining assignment for a mixed request.",
    }
  );

export const chatTaskHandoffInputSchema =
  chatTaskHandoffHistorySchema.safeExtend({
    sourceComparison: taskSourceComparison,
  });

const followUpTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .regex(/^[^\r\n]+$/u);
const messageOutputFields = {
  attachments: z.array(attachmentSchema).min(1).max(4).optional(),
  kind: z.literal("message"),
  purpose: messagePurposeSchema.optional(),
  text: answerTextSchema.optional(),
};
const bubblesSchema = z.array(z.string().trim().min(1).max(4_000)).min(2);
// Five answer bubbles can be followed by two links and a question.
export const finalReplyBubblesSchema = z.array(answerTextSchema).min(2).max(8);
const messageContentSchema = z.strictObject({
  ...messageOutputFields,
  chartId: optionalChartIdSchema,
  bubbles: finalReplyBubblesSchema.optional(),
});
type MessageContent = z.infer<typeof messageContentSchema>;

function requireMessageContent(
  message: MessageContent,
  context: z.RefinementCtx
) {
  if (
    message.chartId &&
    (message.purpose !== "final" || !(message.text || message.bubbles))
  ) {
    context.addIssue({
      code: "custom",
      message: "Attach a chart to a final text answer.",
    });
  }
  if (message.bubbles && (message.text || message.purpose === "progress")) {
    context.addIssue({
      code: "custom",
      message: "Use bubbles in place of text for a multi-message final answer.",
    });
  }
  if (!message.text && !message.bubbles && !message.attachments) {
    context.addIssue({
      code: "custom",
      message: "A message must include text or at least one attachment.",
    });
  }
}

const messageOutputSchema = messageContentSchema
  .extend({
    keySources: keySourcesSchema.optional(),
    reattachedChart: z.literal(true).optional(),
    comparisonImageId: z.uuidv4().optional(),
    replyTo: replyReferenceSchema.optional(),
  })
  .superRefine((message, context) => {
    requireMessageContent(message, context);
  });

const linkOutputSchema = z.strictObject({
  kind: z.literal("link"),
  purpose: messagePurposeSchema.optional(),
  replyTo: replyReferenceSchema.optional(),
  url: nativeLinkSchema,
});

// Gemini requires an object at the root of a function's input schema.
// The output schema still enforces which fields each kind of message uses.
export const sendMessageInputSchema = z.strictObject({
  ...messageOutputFields,
  kind: z.enum(["message", "link"]),
  replyTo: z
    .strictObject({
      id: z.string().min(1).optional(),
      kind: z.enum(["current", "task", "automation"]),
    })
    .optional(),
  url: nativeLinkSchema.optional(),
});

const interactiveMessageFields = sendMessageInputSchema.extend({
  sourceLinks: z
    .enum(["requested", "saved_preference"])
    .optional()
    .describe(
      "Set the reason when including links inside the answer to match a request or saved preference. Use keySources for the usual separate source message."
    ),
  kind: sendMessageInputSchema.shape.kind.default("message"),
  bubbles: bubblesSchema.max(5).optional(),
  keySources: keySourcesSchema.optional(),
  chartId: optionalChartIdSchema.describe(
    "Attach a ready chart created in this request. When the user asks to see a chart from this conversation again, attach its original delivered ID to preserve their annotation layout."
  ),
  singleMessage: z
    .literal(true)
    .optional()
    .describe(
      "Set only when the user explicitly requests one message. Use text without followUp or bubbles."
    ),
  followUp: followUpTextSchema
    .nullable()
    .optional()
    .describe(
      "One short next question after a substantive research answer, delivered as its own bubble. For an ordinary chart request, ground the question in the chart and this conversation. Use null for an explicit chart-only request, a simple re-display, or a standalone market price lookup. Also use null for progress, links, sign-offs, a clarification already asking a question, or when the user explicitly asks to omit follow-ups or send a single message."
    ),
});

export const interactiveSendMessageInputSchema = interactiveMessageFields
  .refine(({ text, bubbles }) => !(text && bubbles), {
    message: "Use text or bubbles, not both.",
  })
  .refine(
    ({ keySources, kind, purpose, text, bubbles }) =>
      !keySources ||
      (kind === "message" &&
        purpose !== "progress" &&
        (text !== undefined || bubbles !== undefined)),
    { message: "Include an answer when adding keySources." }
  )
  .refine(
    ({ singleMessage, bubbles, followUp, text, kind, purpose }) =>
      !singleMessage ||
      (kind === "message" &&
        purpose !== "progress" &&
        !!text &&
        !bubbles &&
        !followUp),
    { message: "Use text and no follow-up for an explicitly single message." }
  )
  .refine(
    ({ purpose, text, chartId, followUp, bubbles, kind }) =>
      purpose !== "progress" ||
      (!chartId &&
        !followUp &&
        !bubbles &&
        kind === "message" &&
        chatProgressTextSchema.safeParse(text).success),
    {
      message:
        "Use one short plain-text progress message. Attach a chart to a final text answer.",
    }
  );

export const sendMessageOutputSchema = z.discriminatedUnion("kind", [
  messageOutputSchema,
  linkOutputSchema,
]);

export const sendMessageToolResultSchema = z.object({
  kind: z.literal("tool-result"),
  output: sendMessageOutputSchema,
  toolName: z.enum(["send_message", "share_contact"]),
});
