import { defineDynamic, defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";
import { marketChartPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import { prepareMarketWatchRule } from "@agent/lib/market-watches/validation";
import { watchIntervalMinutes } from "@agent/lib/market-watches/evaluate";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { resolveModeValue } from "@agent/lib/mode";
import { onDemandInChat } from "@agent/lib/chat-tools";
import {
  scheduleEdit,
  scheduleListSummary,
  scheduleOwner,
  scheduleRegistration,
  scheduleReplyAnchor,
  scheduleSummary,
} from "@agent/lib/schedules/tools";
import {
  createScheduledAgentJob,
  listScheduledAgentJobs,
  updateScheduledAgentJob,
} from "@db/services/scheduled-agent-jobs";
import {
  createMarketWatch,
  listMarketWatches,
  updateMarketWatch,
} from "@db/services/market-watches";
import { timezoneSchema } from "@shared/schedules/timing";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import {
  marketWatchRule,
  type MarketWatchRule,
} from "@shared/market-data/watch";

function origin(context: ToolContext) {
  const principal = marketChartPrincipal(context);
  if (!principal)
    throw new Error("An authenticated Motive conversation is required.");
  const telegram = context.channel.kind === "channel:telegram";
  const topicId = z.coerce
    .number()
    .int()
    .nonnegative()
    .parse(principal.attributes.telegramTopicId ?? 0);
  const anchorId = z
    .string()
    .regex(/^\d+$/u)
    .safeParse(principal.attributes.telegramMessageId).data;
  return {
    scope: scopeFromPrincipal(principal),
    sessionId: context.session.id,
    channel: telegram ? ("telegram" as const) : ("web" as const),
    topicId: telegram ? topicId : 0,
    anchorId: telegram ? (anchorId ?? "") : "",
  };
}

function describeRule(rule: MarketWatchRule) {
  if (rule.kind !== "python") return rule;
  const { script: _script, ...summary } = rule;
  return summary;
}

// Keep the provider-facing tool declaration small. The typed watch contract
// still validates every field after decoding the model's JSON.
const authoredRule = z
  .string()
  .min(2)
  .max(20_000)
  .describe(
    [
      'JSON text for one rule. All market symbols are strings, e.g. "005930".',
      'schedule: {kind:"schedule",prompt,timing,missedRunPolicy?}. Use for reminders and work at a known time or recurring time. Supply the exact work in prompt. timing is {kind:"once",at:ISO datetime with offset}, {kind:"interval",anchoredAt:ISO datetime with offset,everyMinutes:number}, or {kind:"calendar",frequency:"daily"|"weekdays"|"weekly",localTime:"HH:MM",timezone:IANA timezone,weekday?:0-6 (Sunday=0, required for weekly)}. Calendar timing follows the user’s local clock. missedRunPolicy defaults to run_latest; choose catch_up only when each missed occurrence should run. For edits provide kind and only the replacement prompt or timing.',
      'price_cross: {kind,symbol,market:"KR"|"US",direction:"above"|"below",threshold:number}.',
      'technical: {kind,symbol,market,evaluation:"1m"|"1d",anyOf:[{allOf:[{left,op,right}]}]}. Operands: {kind:"number",value}, {kind:"candle",interval,field:"open"|"high"|"low"|"close"|"volume"}, or {kind:"indicator",interval,request:{type,period},series?}. Operands see the latest closed bar, with no offset or previous-bar parameter. Operators are gt, gte, lt, lte, eq, crosses_above, crosses_below. A single-line study needs no series; multi-line studies use keys such as macd, signal, histogram, upper or lower.',
      'python: {kind,symbol,market,evaluation,lookback:{"1m"?:number,"1d"?:number}}. Supply the code in the separate pythonScript argument. Use for comparisons between individual past candles (such as two higher lows or a close above the previous bar high), sequences, and other unsupported logic. Include the evaluation interval in lookback.',
      'sec_filing: {kind,symbol,forms:["8-K","10-K","10-Q","20-F","6-K","40-F","S-1","F-1","SC 13D","SC 13G","4"]}. Select only the requested form types.',
      'dart_filing: {kind,company,titleContains?:[string],corrections?:"include"|"only"|"exclude"}. Use a Korean company name or stock code. titleContains matches alternative official filing title fragments, e.g. "공급계약" or "분기보고서". Omit titleContains only for every filing. Set corrections to "only" for correction-only requests. The server resolves the corporation code.',
      "news_change: {kind,subject,query,known,changes,issuerSymbol?}. Only public company and event words belong in query.",
    ].join(" ")
  );

const registrationRule = z.discriminatedUnion("kind", [
  ...marketWatchRule.options,
  scheduleRegistration,
]);
const editedRule = z.discriminatedUnion("kind", [
  ...marketWatchRule.options,
  scheduleEdit,
]);

const watchReference = z
  .string()
  .describe("Exact item ID returned by watches_list or watches_create.")
  .transform((value, ctx) => {
    const entry = /^(schedule|condition):(.+)$/u.exec(value);
    const parsed = z
      .object({ kind: z.enum(["schedule", "condition"]), id: z.uuid() })
      .safeParse({ kind: entry?.[1], id: entry?.[2] });
    if (parsed.success) return parsed.data;
    ctx.addIssue({
      code: "custom",
      message: "Use the exact item ID from watches_list.",
    });
    return z.NEVER;
  });

const pythonScriptInput = z
  .string()
  .trim()
  .min(1)
  .max(12_000)
  .optional()
  .describe(
    "Required for kind python. Pass plain Python. Start with bars = load_rows(0)['bars']['1m'] for minute candles, or replace '1m' with '1d' for daily candles. load_rows returns Python dictionaries and lists: use bars[-1]['close'], not bars[-1].close. The top-level dictionary also contains symbol, market, evaluation and asOf. Candles are ordered oldest first and each has at, open, high, low, close, volume. Call emit({'matched': bool, 'evidence': [{'label': str, 'value': number}]}) once. Use only the supplied closed bars."
  );

const watchTitle = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe(
    "Short display title describing the alert condition in the user's language. Supply separately from the JSON rule."
  );

const alertContextInput = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(
    mayRetainWebChatText,
    "Use an alert context without sensitive details."
  )
  .describe(
    "Optional short description of what the user actually asked to keep an eye on. Supply only when confirmed in conversation."
  );

const alertTimezoneInput = timezoneSchema.describe(
  "The user's known IANA time zone for condition alerts. Defaults to Asia/Seoul."
);

function decodeRule<T extends z.ZodType>(
  schema: T,
  source: string,
  script: string | undefined,
  title: string | undefined,
  ctx: Pick<z.RefinementCtx, "addIssue">
): z.output<T> {
  let input: unknown;
  try {
    input = JSON.parse(source);
  } catch {
    ctx.addIssue({
      code: "custom",
      message: "Write the monitoring rule as a valid JSON object.",
      path: ["rule"],
    });
    return z.NEVER;
  }
  const object = z.record(z.string(), z.unknown()).safeParse(input);
  if (!object.success) {
    ctx.addIssue({
      code: "custom",
      message: "Write the monitoring rule as a JSON object.",
      path: ["rule"],
    });
    return z.NEVER;
  }
  const fields = object.data;
  if (script !== undefined) fields.script = script;
  if (
    title !== undefined &&
    (fields.kind === "technical" || fields.kind === "python")
  )
    fields.label = title;
  const parsed = schema.safeParse(fields);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) {
    ctx.addIssue({
      code: "custom",
      message: issue.message,
      path:
        issue.path[0] === "script"
          ? ["pythonScript"]
          : issue.path[0] === "label"
            ? ["title"]
            : ["rule", ...issue.path],
    });
  }
  return z.NEVER;
}

function watchReceipt(
  watch: Pick<
    NonNullable<Awaited<ReturnType<typeof updateMarketWatch>>>,
    | "id"
    | "channel"
    | "rule"
    | "mode"
    | "status"
    | "validationError"
    | "lastCheck"
    | "lastCheckAt"
    | "nextCheckAt"
  >
) {
  const {
    id,
    channel,
    rule,
    mode,
    status,
    validationError,
    lastCheck,
    lastCheckAt,
    nextCheckAt,
  } = watch;
  return {
    id: `condition:${id}`,
    kind: "condition" as const,
    channel,
    rule: describeRule(rule),
    mode,
    status,
    ...(status === "validation_failed" && { validationError }),
    lastCheck,
    lastCheckAt: lastCheckAt?.toISOString() ?? null,
    nextAt: status === "active" ? nextCheckAt.toISOString() : null,
  };
}

const create = defineTool({
  description:
    "Register a requested reminder, scheduled task, or condition alert. Choose kind schedule for a known time and put the exact requested work in its prompt. Confirm timed registrations in one plain-text sentence with the time or cadence. For conditions, choose price_cross, technical, python, dart_filing, sec_filing or news_change. Each technical allOf group is AND and anyOf combines groups with OR. For a 1m close crossing the daily SMA20, use a 1m close, crosses_above, and a 1d indicator with request {type:'sma',period:20}. Choose once unless the user wants repeat condition alerts. For status validating, confirm receipt and say monitoring starts after verification. For active, confirm the saved rule and cadence. LINQ supports time-based schedules.",
  inputSchema: z
    .strictObject({
      rule: authoredRule,
      title: watchTitle.optional(),
      pythonScript: pythonScriptInput,
      mode: z.enum(["once", "each_change"]).default("once"),
      alertContext: alertContextInput.optional(),
      timeZone: alertTimezoneInput.optional(),
      language: z
        .enum(["ko", "en"])
        .optional()
        .describe(
          "Language of a condition alert. Timed work uses the language specified in its prompt."
        ),
    })
    .transform(
      (
        { rule, pythonScript, title, mode, language, alertContext, timeZone },
        ctx
      ) => {
        const decoded = decodeRule(
          registrationRule,
          rule,
          pythonScript,
          title,
          ctx
        );
        if (decoded.kind === "schedule")
          return { kind: "schedule" as const, rule: decoded };
        if (!language) {
          ctx.addIssue({
            code: "custom",
            message: "Choose a language for the condition alert.",
            path: ["language"],
          });
          return z.NEVER;
        }
        return {
          kind: "condition" as const,
          rule: decoded,
          mode,
          language,
          alertContext,
          timeZone,
        };
      }
    ),
  async execute(input, context) {
    if (input.kind === "schedule") {
      const { scope, conversation } = scheduleOwner(context);
      const { timing, prompt, missedRunPolicy } = input.rule;
      const job = await createScheduledAgentJob(scope, {
        ...conversation,
        timing,
        prompt,
        missedRunPolicy,
        replyAnchorMessageId: scheduleReplyAnchor(context),
      });
      return scheduleSummary(job);
    }
    const { scope, ...location } = origin(context);
    const watch = await createMarketWatch(scope, {
      ...location,
      mode: input.mode,
      language: input.language,
      alertContext: input.alertContext,
      timeZone: input.timeZone,
      rule: prepareMarketWatchRule(input.rule),
      requestKey: `${location.sessionId}:${context.callId}`,
    });
    return {
      ...watchReceipt(watch),
      intervalMinutes: watchIntervalMinutes(watch.rule),
    };
  },
});

const list = defineTool({
  description:
    "List timed schedules in the current conversation and supported condition alerts for this account. Use the returned item ID for updates. Show both kinds when the user asks what is set up.",
  inputSchema: z.strictObject({}),
  async execute(_input, context) {
    const { scope, conversation } = scheduleOwner(context);
    const [schedules, watches] = await Promise.all([
      listScheduledAgentJobs(scope, conversation),
      marketChartPrincipal(context) ? listMarketWatches(scope) : [],
    ]);
    return [
      ...schedules.map(scheduleListSummary),
      ...watches.map(({ latestAlert, ...watch }) =>
        Object.assign(watchReceipt(watch), {
          latestAlert: latestAlert && {
            ...latestAlert,
            at: latestAlert.at.toISOString(),
          },
        })
      ),
    ].toSorted(
      (a, b) =>
        Number(a.nextAt === null) - Number(b.nextAt === null) ||
        (a.nextAt ?? "").localeCompare(b.nextAt ?? "") ||
        a.id.localeCompare(b.id)
    );
  },
});

const update = defineTool({
  description:
    "Change, pause, resume, or cancel a timed schedule or condition alert by its exact item ID from watches_list. Use kind schedule to edit its timing or prompt, and a condition rule to replace an alert condition. Status active retries a condition whose validation failed. Status validating means the replacement or resumed condition was received and awaits verification. Pause prevents future runs; cancellation also removes scheduled runs that are still queued. List items first when the target is ambiguous.",
  inputSchema: z
    .strictObject({
      id: watchReference,
      rule: authoredRule.optional(),
      title: watchTitle.optional(),
      pythonScript: pythonScriptInput,
      status: z.enum(["active", "paused", "cancelled"]).optional(),
      alertContext: alertContextInput.optional(),
      timeZone: alertTimezoneInput.optional(),
    })
    .refine(
      ({ rule, status, alertContext, timeZone }) =>
        Boolean(rule ?? status ?? alertContext ?? timeZone),
      "Provide a condition, status, or alert presentation change."
    )
    .refine(
      ({ rule, pythonScript }) => !pythonScript || rule !== undefined,
      "Supply a rule when replacing its Python script."
    )
    .transform(({ rule, pythonScript, title, ...options }, ctx) => ({
      ...options,
      rule:
        rule === undefined
          ? undefined
          : decodeRule(editedRule, rule, pythonScript, title, ctx),
    })),
  async execute(
    { id: { kind, id }, status, rule, alertContext, timeZone },
    context
  ) {
    if (kind === "schedule") {
      if (alertContext !== undefined || timeZone !== undefined)
        throw new Error(
          "Use the timed task's prompt or calendar time zone for scheduled work."
        );
      if (rule && rule.kind !== "schedule")
        throw new Error("Use a schedule rule to edit a timed schedule.");
      const { scope, conversation } = scheduleOwner(context);
      const job = await updateScheduledAgentJob(scope, conversation, id, {
        prompt: rule?.prompt,
        timing: rule?.timing,
        status: status === "cancelled" ? "deleted" : status,
      });
      if (!job) throw new Error("Schedule not found in this conversation.");
      return scheduleSummary(job);
    }
    if (rule?.kind === "schedule")
      throw new Error("Use a condition rule to edit a condition alert.");
    const { scope } = origin(context);
    const watch = await updateMarketWatch(scope, id, {
      status,
      ...(rule && { rule: prepareMarketWatchRule(rule) }),
      alertContext,
      timeZone,
    });
    if (!watch)
      throw new Error(
        "Condition alert is unavailable or changed. Check watches_list."
      );
    return watchReceipt(watch);
  },
});

export default defineDynamic((context) =>
  marketChartPrincipal(context) ||
  (context.channel.kind === "channel:linq" &&
    context.session.auth.current?.principalType === "user")
    ? resolveModeValue(context, {
        interactive: {
          watches_create: onDemandInChat(context, create),
          watches_list: onDemandInChat(context, list),
          watches_update: onDemandInChat(context, update),
        },
      })
    : null
);
