import type { Metadata } from "next";
import { BacktestResult } from "./result";

export const metadata: Metadata = {
  title: "전략 백테스트 | Motive",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function BacktestPage({
  params,
}: PageProps<"/telegram/backtest/[runId]">) {
  const { runId } = await params;
  return <BacktestResult runId={runId} />;
}
