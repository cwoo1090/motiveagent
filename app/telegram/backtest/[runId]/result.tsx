"use client";

import { useQuery } from "@tanstack/react-query";
import { ColorType, LineSeries, createChart } from "lightweight-charts";
import { useEffect, useRef } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@web/components/ui/card";
import { Spinner } from "@web/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@web/components/ui/table";
import { backtestView } from "@shared/backtest/result";
import type { z } from "zod";

const percent = new Intl.NumberFormat("ko-KR", {
  style: "percent",
  maximumFractionDigits: 2,
  signDisplay: "exceptZero",
});
const number = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 4 });
type View = z.output<typeof backtestView>;

function EquityChart({ result }: { readonly result: View }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return undefined;
    const chart = createChart(host.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#ffffff" },
        textColor: "#334155",
      },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false },
    });
    const strategy = chart.addSeries(LineSeries, {
      color: "#03695b",
      lineWidth: 2,
    });
    strategy.setData(
      result.curve.map(({ date, equity }) => ({ time: date, value: equity }))
    );
    const benchmark = chart.addSeries(LineSeries, {
      color: "#64748b",
      lineWidth: 2,
    });
    benchmark.setData(
      result.curve.map(({ date, benchmark: capital }) => ({
        time: date,
        value: capital,
      }))
    );
    if (result.comparison) {
      const comparison = chart.addSeries(LineSeries, {
        color: "#9a551b",
        lineWidth: 2,
      });
      comparison.setData(
        result.comparison.curve.map(({ date, equity }) => ({
          time: date,
          value: equity,
        }))
      );
    }
    chart.timeScale().fitContent();
    return () => {
      chart.remove();
    };
  }, [result]);
  return (
    <figure aria-label="시작 자산 100 기준 전략, 단순 보유와 이전 실행의 자산 변화">
      <div ref={host} className="h-64 w-full" />
    </figure>
  );
}

export function BacktestResult({ runId }: { readonly runId: string }) {
  const query = useQuery({
    queryKey: ["backtest-result", runId],
    retry: false,
    async queryFn({ signal }) {
      const initData = new URLSearchParams(window.location.hash.slice(1)).get(
        "tgWebAppData"
      );
      const response = await fetch(
        `/telegram/backtest/${encodeURIComponent(runId)}/data`,
        {
          cache: "no-store",
          headers: initData ? { "x-telegram-init-data": initData } : undefined,
          signal,
        }
      );
      if (!response.ok)
        throw new Error("이 계정에서 백테스트 결과를 열 수 없어요.");
      return backtestView.parse(await response.json());
    },
  });
  const result = query.data;
  if (!result)
    return (
      <main className="mx-auto max-w-3xl p-5">
        {query.isPending ? (
          <Spinner aria-label="백테스트를 불러오는 중" />
        ) : (
          <p role="alert">이 계정에서 백테스트 결과를 열 수 없어요.</p>
        )}
      </main>
    );
  const first = result.curve[0];
  const last = result.curve.at(-1);

  return (
    <main className="mx-auto max-w-3xl min-w-0 space-y-4 p-4">
      <header className="space-y-2">
        <h1 className="type-page-title">{result.strategy}</h1>
        <p className="type-caption text-muted-foreground">
          {result.symbols.join(", ")} · {first?.date} ~ {last?.date}
        </p>
        <p className="type-body">{result.assumptions}</p>
        <p className="type-caption text-muted-foreground">
          다음 거래일 시가에 가상 체결 · 편도 비용{" "}
          {percent.format(result.feeBps / 10000)} · 제공사 수정주가 기준
        </p>
      </header>
      <Card>
        <CardHeader>
          <CardTitle>자산 변화</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-x-4 gap-y-1 type-caption">
            <span className="text-[#03695b]">
              전략 {percent.format((last?.equity ?? 100) / 100 - 1)}
            </span>
            <span className="text-[#64748b]">
              단순 보유 {percent.format((last?.benchmark ?? 100) / 100 - 1)}
            </span>
            {result.comparison && (
              <span className="text-[#9a551b]">
                이전 · {result.comparison.strategy}
              </span>
            )}
          </div>
          <EquityChart result={result} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>가상 체결 내역 ({result.trades.length}건)</CardTitle>
        </CardHeader>
        <CardContent>
          {result.trades.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">체결일</TableHead>
                  <TableHead scope="col">종목</TableHead>
                  <TableHead scope="col">거래</TableHead>
                  <TableHead scope="col">가격 ({result.currency})</TableHead>
                  <TableHead scope="col">조건</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {result.trades.map((trade) => (
                  <TableRow key={`${trade.date}-${trade.symbol}`}>
                    <TableCell>{trade.date}</TableCell>
                    <TableCell>{trade.symbol}</TableCell>
                    <TableCell>
                      {trade.side === "buy" ? "매수" : "매도"}
                    </TableCell>
                    <TableCell>{number.format(trade.price)}</TableCell>
                    <TableCell className="min-w-32 whitespace-normal">
                      {trade.reason || trade.signalDate}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <p className="type-body">이 기간에 체결된 거래가 없어요.</p>
          )}
        </CardContent>
      </Card>
      <ul className="flex flex-wrap gap-3 type-caption text-muted-foreground">
        {result.sources.map((source) => (
          <li key={source.url}>
            <a className="underline" href={source.url} rel="noreferrer">
              {source.title}
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}
