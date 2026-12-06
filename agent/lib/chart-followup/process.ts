import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import {
  claimChartCloseWatch,
  finishChartCloseWatch,
  prepareChartCloseWatch,
  retryChartCloseWatch,
} from "@db/services/chart-close-watches";
import { env } from "@shared/environment";
import { decideChartCloseContact } from "./contact";
import { observeChartClose } from "./market";

export async function runChartCloseWatches(now?: Date) {
  if (env.MOTIVE_PROACTIVE_REVIEW !== "1") return;
  const job = await claimChartCloseWatch(runtimePersonalNoteNamespace(), now);
  if (!job) return;
  try {
    const input = await prepareChartCloseWatch(job, now);
    if (!input) return;
    const signal = AbortSignal.timeout(90_000);
    const result = await observeChartClose(
      {
        chart: input.original,
        period: job.period,
        originAt: new Date(input.turn.deliveredAt),
        now: now ?? new Date(),
      },
      signal
    );
    if (result.status === "pending") {
      await retryChartCloseWatch(job, result.retryAt, now);
      return;
    }
    if (result.status === "unavailable") {
      await finishChartCloseWatch(
        job,
        input.fingerprint,
        {
          action: "close",
          reason:
            "원래 질문에 해당하는 확정 일봉과 이동평균을 검증할 수 없었다.",
        },
        undefined,
        now
      );
      return;
    }
    const decision = await decideChartCloseContact({
      scope: job.scope,
      turn: input.turn,
      context: input.context,
      userExcerpt: job.userExcerpt,
      answerExcerpt: job.answerExcerpt,
      observation: result.evidence,
      now: now ?? new Date(),
      abortSignal: signal,
    });
    await finishChartCloseWatch(
      job,
      input.fingerprint,
      decision,
      { observation: result.evidence, chart: result.chart },
      now
    );
  } catch {
    console.warn("[chart-close] background check will retry");
    await retryChartCloseWatch(
      job,
      new Date((now?.getTime() ?? Date.now()) + 30 * 60_000),
      now
    );
  }
}
