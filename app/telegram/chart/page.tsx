import type { Metadata } from "next";
import { Badge } from "@web/components/ui/badge";
import { PriceChart } from "./_components/price-chart";
import { latestBar, numberFormat } from "./_lib/sample";

export const metadata: Metadata = {
  title: "모티브테크 샘플 차트 | Motive",
  description:
    "가상 종목 모티브테크의 일봉, 거래량과 20일 이동평균선을 살펴보세요.",
  robots: { index: false, follow: false },
};

export default function TelegramChartPage() {
  const change = latestBar.close - latestBar.previousClose;
  const sign = change > 0 ? "+" : "";
  const changeColor =
    change < 0
      ? "text-blue-700"
      : change > 0
        ? "text-red-700"
        : "text-muted-foreground";

  return (
    <main
      lang="ko"
      className="mx-auto min-h-svh w-full max-w-2xl bg-background px-4 pb-8 text-foreground sm:px-8"
    >
      <header className="flex items-center justify-between border-b py-4">
        <span className="type-section-title">Motive</span>
        <Badge variant="secondary">샘플 데이터</Badge>
      </header>
      <section className="py-6" aria-labelledby="instrument-name">
        <p className="type-caption text-muted-foreground">가상 종목 · 원화</p>
        <h1 id="instrument-name" className="type-page-title mt-1">
          모티브테크
        </h1>
        <div className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <p className="type-banner-metric">
            {numberFormat.format(latestBar.close)}원
          </p>
          <p className={`type-numeric type-label ${changeColor}`}>
            전일 대비 {sign}
            {numberFormat.format(change)}원 ({sign}
            {((change / latestBar.previousClose) * 100).toFixed(2)}%)
          </p>
        </div>
      </section>
      <PriceChart />
      <footer className="mt-6 type-caption text-muted-foreground">
        <a
          href="https://www.tradingview.com/"
          className="underline underline-offset-2"
        >
          TradingView Lightweight Charts™
        </a>
        {" · Copyright © 2025 TradingView, Inc."}
      </footer>
    </main>
  );
}
