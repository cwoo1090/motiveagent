import { defineDynamic, defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";
import { marketChartPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { backtestInput } from "@agent/lib/backtest/input";
import { backtestJob, prepareBacktest } from "@agent/lib/backtest/data";
import { backtestEngine } from "@agent/lib/backtest/engine";
import { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import { readBacktest, saveBacktest } from "@db/services/backtests";
import { ensureScope } from "@db/services/scope";
import { isMotiveChatChannel } from "@shared/chat/channel";
import { marketDate } from "@shared/market-data/toss";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import { backtestResult, backtestView } from "@shared/backtest/result";
import { backtestResultUrl } from "@agent/lib/backtest/result-url";

const failedRun = z.object({
  status: z.literal("error"),
  message: z.string().max(500),
});
const percent = (start: number, end: number) => (end / start - 1) * 100;

function drawdown(values: number[]) {
  let peak = 100;
  let worst = 0;
  for (const current of values) {
    peak = Math.max(peak, current);
    worst = Math.min(worst, percent(peak, current));
  }
  return worst;
}

export default defineDynamic((context) => {
  const principal = marketChartPrincipal(context);
  if (!principal || !isMotiveChatChannel(context.channel.kind)) return null;
  const scope = scopeFromPrincipal(principal);
  return defineTool({
    description: [
      "Run a historical strategy and return the calculated result link. For kind new this tool fetches the instruments' daily OHLCV, including the requested indicator warm-up. Supply the strategy as Python code in the code argument. Copy the user's exact request into request. Specify instruments in one market, completed daily dates, fee basis points per fill, and the strategy assumptions.",
      "Define decide(context) plus optional helper functions. No imports, decorators or external state. Use ordinary math, loops, list/dict operations and functions. Context contains date, session index, symbols, history[symbol] of immutable rows {date,open,high,low,close,volume}, events of {dataset,visibleDate,row}, positions[symbol] of {quantity,average_price,entry_session}, cash, equity, and parameters.",
      "Return {'targets': {'TICKER': 0.5}, 'reason': '...'}, with weights from 0 through 1. Use zero to close a holding; omitted symbols stay unchanged. An empty targets object keeps the portfolio. Orders fill at the next session open, or remain unfilled at the end. Evaluate from historical observations only.",
      "For supplemental data use verified dataset IDs from this turn or uploadedTable for the exact staged path of the user's CSV or TSV. Declare a historical publication or availability column. Use provider updatedAt for investor flows. Read data before generating code and preserve missing observations. Never substitute today's index membership for a historical universe.",
      "To change conditions on the same data, pass kind replay with the exact prior run ID and changed code or parameters. Report the computed metrics and link as [백테스트 결과 보기](resultUrl). Identify unavailable historical data or unsupported fill rules exactly.",
    ].join(" "),
    availableInSubagents: false,
    inputSchema: backtestInput.refine(
      (input) => {
        if (input.kind === "replay") return true;
        const instrument = resolveMarketInstrument(input.instruments[0] ?? "");
        return (
          instrument.status !== "resolved" ||
          input.through < marketDate(instrument.market, context.now)
        );
      },
      {
        path: ["through"],
        error:
          "Set through before today's exchange date. Use the most recent completed session for a trailing period.",
      }
    ),
    approval: {
      request: always(),
      prompt: ({ input }) =>
        [
          input.strategy,
          input.assumptions ?? "저장한 데이터와 체결 기준으로 다시 계산해요.",
          input.kind === "new"
            ? `${input.instruments.join(", ")} · ${input.from} ~ ${input.through} · 다음 거래일 시가 체결 · 편도 비용 ${String(input.feeBps / 100)}%`
            : input.feeBps !== undefined
              ? `다음 거래일 시가 체결 · 편도 비용 ${String(input.feeBps / 100)}%`
              : "다음 거래일 시가 체결",
          "이 조건으로 백테스트할까요?",
        ].join("\n\n"),
    },
    async execute(input, execution) {
      const caller = marketChartPrincipal(execution);
      if (
        !caller ||
        caller.principalId !== principal.principalId ||
        execution.session.id !== context.session.id ||
        execution.session.turn.id !== context.turn?.id
      )
        return {
          status: "error" as const,
          message: "The authenticated backtest turn has changed.",
        };

      const prior =
        input.kind === "replay"
          ? await readBacktest(scope, input.runId)
          : undefined;
      const prepared =
        input.kind === "new"
          ? await prepareBacktest(input, context, execution)
          : undefined;
      if (prepared?.status === "error") return prepared;
      const previous = backtestView.safeParse(prior?.result).data;
      const snapshot = backtestJob.safeParse(prior?.input).data;
      const settings =
        prepared ??
        (snapshot &&
          previous && {
            job: snapshot,
            currency: previous.currency,
            symbols: previous.symbols,
            sources: previous.sources,
          });
      if (!settings)
        return {
          status: "error" as const,
          message: "The saved backtest is unavailable.",
        };
      const job =
        input.kind === "replay"
          ? {
              ...settings.job,
              request: input.request,
              code: input.code ?? settings.job.code,
              feeBps: input.feeBps ?? settings.job.feeBps,
              parameters: { ...settings.job.parameters, ...input.parameters },
            }
          : settings.job;
      const raw = await runPythonAnalysis({
        code: backtestEngine,
        files: [{ path: "backtest.json", content: JSON.stringify(job) }],
        signal: execution.abortSignal,
        maxOutputBytes: 1024 * 1024,
      });
      if (raw.status === "error") return raw;
      const rejected = failedRun.safeParse(raw.result);
      if (rejected.success) return rejected.data;
      const calculated = backtestResult.safeParse(raw.result);
      if (!calculated.success)
        return {
          status: "error" as const,
          message: "The strategy returned an invalid simulation result.",
        };
      const calculatedView = backtestView.parse({
        ...calculated.data,
        strategy: input.strategy,
        symbols: settings.symbols,
        currency: settings.currency,
        sources: settings.sources,
        feeBps: job.feeBps,
        assumptions: input.assumptions ?? previous?.assumptions,
        ...(previous && {
          comparison: { strategy: previous.strategy, curve: previous.curve },
        }),
      });
      await ensureScope(scope);
      const { id: runId, result } = await saveBacktest(scope, {
        sessionId: execution.session.id,
        callId: execution.callId,
        input: job,
        result: calculatedView,
      });
      const first = result.curve[0];
      const last = result.curve.at(-1);
      if (!first || !last) throw new Error("Backtest curve is empty.");
      const resultUrl = backtestResultUrl(
        runId,
        execution.channel.kind === "channel:telegram"
      ).href;
      return {
        status: "ok" as const,
        runId,
        resultUrl,
        strategy: result.strategy,
        symbols: result.symbols,
        from: first.date,
        through: last.date,
        feeBps: result.feeBps,
        returnPercent: percent(100, last.equity),
        benchmarkReturnPercent: percent(100, last.benchmark),
        maxDrawdownPercent: drawdown(result.curve.map(({ equity }) => equity)),
        fills: result.trades.length,
        assumptions: result.assumptions,
        sources: result.sources,
      };
    },
  });
});
