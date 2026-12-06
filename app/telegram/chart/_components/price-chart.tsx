"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  LineSeries,
  type IChartApi,
  type ISeriesApi,
  type LineData,
} from "lightweight-charts";
import { Minus, Plus, RotateCcw, Spline } from "lucide-react";
import { Button } from "@web/components/ui/button";
import { Switch } from "@web/components/ui/switch";
import { average20, latestBar, numberFormat, sampleBars } from "../_lib/sample";

const up = "#d33946";
const down = "#2862bd";
const averageColor = "#a26513";
const trendColor = "#087c72";

function showLatest(chart: IChartApi) {
  chart.timeScale().setVisibleLogicalRange({
    from: sampleBars.length - 40,
    to: sampleBars.length + 1,
  });
}

export function PriceChart() {
  const container = useRef<HTMLElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const averageRef = useRef<ISeriesApi<"Line"> | null>(null);
  const trendRef = useRef<ISeriesApi<"Line"> | null>(null);
  const startPoint = useRef<LineData<string> | null>(null);
  const [showAverage, setShowAverage] = useState(true);
  const [selectedBar, setSelectedBar] = useState(latestBar);
  const [drawing, setDrawing] = useState<"off" | "start" | "end" | "drawn">(
    "off"
  );

  const handleTap = useEffectEvent(
    (
      event: PointerEvent,
      chart: IChartApi,
      candles: ISeriesApi<"Candlestick">
    ) => {
      const bounds = container.current?.getBoundingClientRect();
      if (!bounds) return;
      const x = event.clientX - bounds.left;
      const y = event.clientY - bounds.top;
      const pricePane = chart.paneSize(0);
      if (
        x < 0 ||
        x >= pricePane.width ||
        y < 0 ||
        y >= pricePane.height + chart.paneSize(1).height
      )
        return;
      const logical = chart.timeScale().coordinateToLogical(x);
      const bar =
        logical === null ? undefined : sampleBars[Math.round(logical)];
      if (!bar) return;
      setSelectedBar(bar);
      if (y >= pricePane.height || (drawing !== "start" && drawing !== "end"))
        return;
      const value = candles.coordinateToPrice(y);
      if (value === null || !trendRef.current) return;
      const point = { time: bar.time, value };
      const start = startPoint.current;
      if (!start) {
        startPoint.current = point;
        trendRef.current.setData([point]);
        setDrawing("end");
      } else if (start.time !== point.time) {
        trendRef.current.setData(
          start.time < point.time ? [start, point] : [point, start]
        );
        setDrawing("drawn");
      }
    }
  );

  useEffect(() => {
    const figure = container.current;
    if (!figure) return undefined;
    const chart = createChart(figure, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#ffffff" },
        textColor: "#545d69",
        fontSize: 11,
        panes: { enableResize: false, separatorColor: "#dce1e8" },
      },
      localization: { locale: "ko-KR", dateFormat: "yyyy.MM.dd" },
      grid: { vertLines: { visible: false }, horzLines: { color: "#edf0f3" } },
      rightPriceScale: { borderVisible: false },
      timeScale: {
        borderColor: "#dce1e8",
        fixLeftEdge: true,
        minBarSpacing: 2,
      },
      handleScroll: { horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { pinch: true },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: up,
      downColor: down,
      wickUpColor: up,
      wickDownColor: down,
      borderVisible: false,
      priceFormat: { type: "price", precision: 0, minMove: 1 },
    });
    candles.setData(sampleBars);
    const average = chart.addSeries(LineSeries, {
      color: averageColor,
      lineWidth: 1,
      lastValueVisible: false,
      priceLineVisible: false,
      crosshairMarkerVisible: false,
    });
    average.setData(average20);
    const trend = chart.addSeries(LineSeries, {
      color: trendColor,
      lineWidth: 2,
      pointMarkersVisible: true,
      pointMarkersRadius: 3,
      lastValueVisible: false,
      priceLineVisible: false,
      crosshairMarkerVisible: false,
    });
    const volume = chart.addSeries(
      HistogramSeries,
      {
        priceFormat: { type: "volume" },
        priceLineVisible: false,
        lastValueVisible: false,
      },
      1
    );
    volume.setData(
      sampleBars.map((bar) => ({
        time: bar.time,
        value: bar.volume,
        color: bar.close >= bar.open ? "#e89097" : "#86a8de",
      }))
    );
    candles.getPane().setStretchFactor(3);
    volume
      .priceScale()
      .applyOptions({ scaleMargins: { top: 0.15, bottom: 0 } });
    showLatest(chart);
    // The chart's double-tap detector drops the second tap even on distant bars.
    // Track stationary single-pointer taps so both drawing anchors are retained.
    let press: PointerEvent | undefined;
    function rememberPress(event: PointerEvent) {
      press = event.isPrimary && event.button === 0 ? event : undefined;
    }
    function finishPress(event: PointerEvent) {
      const start = press;
      press = undefined;
      if (
        start?.pointerId === event.pointerId &&
        Math.hypot(
          event.clientX - start.clientX,
          event.clientY - start.clientY
        ) < 8
      ) {
        handleTap(event, chart, candles);
      }
    }
    figure.addEventListener("pointerdown", rememberPress);
    figure.addEventListener("pointerup", finishPress);
    chartRef.current = chart;
    averageRef.current = average;
    trendRef.current = trend;
    return () => {
      figure.removeEventListener("pointerdown", rememberPress);
      figure.removeEventListener("pointerup", finishPress);
      chartRef.current = null;
      averageRef.current = null;
      trendRef.current = null;
      chart.remove();
    };
  }, []);

  function changeZoom(factor: number) {
    const scale = chartRef.current?.timeScale();
    const range = scale?.getVisibleLogicalRange();
    if (!range || !scale) return;
    const width = Math.min(
      sampleBars.length + 2,
      Math.max(10, (range.to - range.from) * factor)
    );
    const to = Math.max(width - 1, Math.min(sampleBars.length + 1, range.to));
    scale.setVisibleLogicalRange({ from: to - width, to });
  }

  function changeDrawing() {
    startPoint.current = null;
    trendRef.current?.setData([]);
    setDrawing(drawing === "off" ? "start" : "off");
  }

  const drawingGuide =
    drawing === "start"
      ? "가격 차트에서 추세선의 시작점을 눌러주세요."
      : drawing === "end"
        ? "다른 날짜의 끝점을 눌러 추세선을 완성하세요."
        : "좌우로 밀어 이동하고 두 손가락으로 확대하세요. 봉을 누르면 해당 일자의 가격을 볼 수 있어요.";

  return (
    <section aria-labelledby="daily-chart-title" className="border-y py-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2">
        <h2 id="daily-chart-title" className="type-section-title">
          일봉 · 거래량
        </h2>
        <label
          className="flex min-h-11 cursor-pointer items-center gap-2 type-label"
          htmlFor="average-20"
        >
          <span aria-hidden="true" className="h-0.5 w-4 bg-amber-700" />
          20일 이동평균선
          <Switch
            id="average-20"
            checked={showAverage}
            onCheckedChange={(visible) => {
              averageRef.current?.applyOptions({ visible });
              setShowAverage(visible);
            }}
          />
        </label>
      </div>
      <figure
        ref={container}
        aria-label="모티브테크 일봉 및 거래량 차트"
        aria-describedby="chart-help"
        className="h-[clamp(260px,43svh,420px)] w-full"
      />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2">
        <Button
          variant="outline"
          onClick={changeDrawing}
          className="min-h-11"
          aria-pressed={drawing !== "off"}
        >
          <Spline aria-hidden="true" />
          {drawing === "drawn"
            ? "추세선 지우기"
            : drawing === "off"
              ? "추세선 그리기"
              : "그리기 취소"}
        </Button>
        <div className="flex items-center">
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label="차트 축소"
            onClick={() => {
              changeZoom(1.5);
            }}
          >
            <Minus />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label="차트 확대"
            onClick={() => {
              changeZoom(1 / 1.5);
            }}
          >
            <Plus />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label="최근 구간으로 복귀"
            onClick={() => {
              if (chartRef.current) showLatest(chartRef.current);
            }}
          >
            <RotateCcw />
          </Button>
        </div>
      </div>
      <p
        id="chart-help"
        aria-live="polite"
        className="mt-2 type-caption text-muted-foreground"
      >
        {drawingGuide}
      </p>
      <div className="mt-4 border-t pt-4">
        <h3 className="type-label">
          <time dateTime={selectedBar.time}>
            {selectedBar.time.replaceAll("-", ".")}
          </time>{" "}
          일봉
        </h3>
        <dl className="mt-2 grid grid-cols-3 gap-x-4 gap-y-2 sm:grid-cols-5">
          {[
            ["시가", `${numberFormat.format(selectedBar.open)}원`],
            ["고가", `${numberFormat.format(selectedBar.high)}원`],
            ["저가", `${numberFormat.format(selectedBar.low)}원`],
            ["종가", `${numberFormat.format(selectedBar.close)}원`],
            ["거래량", `${numberFormat.format(selectedBar.volume)}주`],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className="type-caption text-muted-foreground">{label}</dt>
              <dd className="type-numeric type-label">{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
