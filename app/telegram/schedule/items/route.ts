import { z } from "zod";
import { telegramMiniAppScope } from "@app/telegram/_lib/init-data";
import {
  listScheduledAgentJobs,
  updateScheduledAgentJob,
} from "@db/services/scheduled-agent-jobs";
import { computeNextRun } from "@shared/schedules/timing";

const headers = { "cache-control": "private, no-store" };
const topicId = z
  .string()
  .regex(/^(?:0|[1-9]\d*)$/u)
  .transform(Number)
  .pipe(z.int().nonnegative());
const toggle = z.strictObject({
  id: z.uuid(),
  revision: z.int().nonnegative(),
  status: z.enum(["active", "paused"]),
});

async function scheduleOwner(request: Request) {
  const scope = await telegramMiniAppScope(
    request.headers.get("x-telegram-init-data")
  );
  if (!scope) return new Response(null, { status: 403, headers });

  const topic = topicId.safeParse(
    new URL(request.url).searchParams.get("topic") ?? "0"
  );
  if (!topic.success) return new Response(null, { status: 400, headers });

  return {
    scope,
    conversation: {
      conversationChannel: "telegram" as const,
      conversationId: scope.userId.slice("telegram:".length),
      telegramTopicId: topic.data || undefined,
    },
  };
}

function scheduleItem(
  job: Awaited<ReturnType<typeof listScheduledAgentJobs>>[number],
  now: Date
) {
  const latest = job.latestRun;
  return {
    id: job.id,
    prompt: job.prompt,
    status: job.status,
    revision: job.revision,
    timing: job.timing,
    nextAt: job.nextRunAt?.toISOString() ?? null,
    canResume:
      job.status === "paused" && Boolean(computeNextRun(job.timing, now)),
    latestRun: latest && {
      at: latest.scheduledFor.toISOString(),
      status: latest.status,
      outcome: latest.outcome?.kind,
    },
  };
}

export type TelegramSchedule = ReturnType<typeof scheduleItem>;

export async function GET(request: Request) {
  const owner = await scheduleOwner(request);
  if (owner instanceof Response) return owner;
  const jobs = await listScheduledAgentJobs(owner.scope, owner.conversation);
  const now = new Date();
  return Response.json(
    jobs.map((job) => scheduleItem(job, now)),
    { headers }
  );
}

export async function PATCH(request: Request) {
  const owner = await scheduleOwner(request);
  if (owner instanceof Response) return owner;
  const parsed = toggle.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400, headers });

  const { id, revision, status } = parsed.data;
  const job = await updateScheduledAgentJob(
    owner.scope,
    owner.conversation,
    id,
    {
      status: status === "active" ? "paused" : "active",
      ifUnchanged: { revision, status },
    }
  );
  return new Response(null, { status: job ? 204 : 409, headers });
}
