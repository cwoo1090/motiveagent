/// <reference path="./standalone.d.ts" />
import { hitsHistogram } from "./bar-hit.js";
import { drawPaneTitle } from "./study-overlays.js";

/** @typedef {NonNullable<import('../../shared/telegram-chart/contract.ts').PriceChartSnapshot['investorFlow']>} Flow */
/** @typedef {Flow['investors'][number]} Investor */
/** @typedef {import('lightweight-charts').UTCTimestamp} Timestamp */
/** @typedef {import('lightweight-charts').ISeriesApi<'Histogram'>} Histogram */

const investorNames = {
  foreigner: "외국인",
  institution: "기관",
  individual: "개인",
  otherCorporation: "기타법인",
};
const publicationNames = {
  reported: "",
  provisional: "잠정",
  partial: "일부 집계",
};
const shares = new Intl.NumberFormat("ko-KR", { signDisplay: "exceptZero" });
const axis = new Intl.NumberFormat("ko-KR", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** @type {import('lightweight-charts').SeriesOptionsCommon['priceFormat']} */
const priceFormat = {
  type: "custom",
  minMove: 1,
  formatter: (value) => axis.format(value),
};

/**
 * @template {number} T
 * @param {{time: T}[]} bars
 * @param {ReadonlyMap<number, Flow['rows'][number]>} rows
 * @param {Investor} investor
 */
export function investorHistogram(bars, rows, investor) {
  return bars.flatMap(({ time }) => {
    const value = rows.get(time)?.[investor];
    if (value == null) return [];
    return [
      {
        time,
        value,
        color: value > 0 ? "#ba4450" : value < 0 ? "#396db4" : "#34463e",
      },
    ];
  });
}

/**
 * Daily chart times encode the Korean exchange date at UTC midnight. Join to
 * those keys so missing reports and days without candles never shift bars.
 * @param {Flow} flow
 * @param {{time: Timestamp}[]} bars
 * @param {import('lightweight-charts').IChartApi} chart
 * @param {{figure: HTMLElement, menu: HTMLElement, caption: HTMLElement, tooltip: HTMLElement, publication: HTMLElement}} elements
 */
export function addInvestorFlow(flow, bars, chart, elements) {
  const rows = new Map(
    flow.rows.map((row) => [Date.parse(row.date) / 1000, row])
  );
  /** @type {Map<Investor, Histogram>} */
  const visible = new Map();
  /** @type {Map<Investor, HTMLElement>} */
  const readings = new Map();
  const firstAnalysisTime = bars[0]?.time;
  let displayedBars = bars;
  /** @type {Array<() => { gap: boolean, zero: boolean }>} */
  const refreshers = [];
  for (const investor of flow.investors) {
    const title = investorNames[investor] + " 순매수량";
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const caption = document.createTextNode(title);
    label.append(checkbox, caption);
    elements.menu.append(label);
    const reading = document.createElement("div");
    const name = document.createElement("dt");
    name.textContent = title;
    const amount = document.createElement("dd");
    reading.append(name, amount);
    elements.tooltip.append(reading);
    readings.set(investor, amount);

    // A genuinely missing report should never deselect a user's chosen pane.
    let enabled = true;
    /** @type {import("lightweight-charts").ISeriesApi<"Line"> | undefined} */
    let zeroDots;
    function refresh() {
      const values = investorHistogram(displayedBars, rows, investor);
      const zeros = values.filter(({ value }) => value === 0);
      const gap = values.length < displayedBars.length;
      caption.textContent = gap
        ? title +
          ` · ${String(values.length)}/${String(displayedBars.length)}일`
        : title;
      checkbox.disabled = values.length === 0;
      checkbox.checked = enabled && !checkbox.disabled;
      let series = visible.get(investor);
      if (checkbox.checked) {
        if (!series) {
          series = chart.addSeries(
            window.LightweightCharts.HistogramSeries,
            {
              base: 0,
              priceFormat,
              lastValueVisible: false,
              priceLineVisible: false,
            },
            chart.panes().length
          );
          series
            .priceScale()
            .applyOptions({ scaleMargins: { top: 0.23, bottom: 0.1 } });
          series.createPriceLine({
            price: 0,
            color: "#9ba9a2",
            lineWidth: 1,
            lineStyle: window.LightweightCharts.LineStyle.Dashed,
            axisLabelVisible: false,
          });
          drawPaneTitle(series, title + " (주)");
          visible.set(investor, series);
          chart.panes()[0]?.setStretchFactor(3);
        }
        series.setData(values);
        if (zeros.length) {
          zeroDots ??= chart.addSeries(
            window.LightweightCharts.LineSeries,
            {
              priceFormat,
              lastValueVisible: false,
              priceLineVisible: false,
              lineVisible: false,
              pointMarkersVisible: true,
              pointMarkersRadius: 2.5,
              crosshairMarkerVisible: false,
              autoscaleInfoProvider: () => null,
            },
            series.getPane().paneIndex()
          );
          zeroDots.setData(zeros);
        } else zeroDots?.setData([]);
      } else if (series) {
        if (zeroDots) chart.removeSeries(zeroDots);
        zeroDots = undefined;
        chart.removeSeries(series);
        visible.delete(investor);
      }
      elements.figure.style.setProperty("--flow-count", String(visible.size));
      return { gap, zero: zeros.length > 0 };
    }
    refreshers.push(refresh);
    checkbox.addEventListener("change", () => {
      enabled = checkbox.checked;
      refresh();
    });
  }
  /** @type {Timestamp | undefined} */
  let selectedTime;
  /** @param {Timestamp} time */
  function select(time) {
    selectedTime = time;
    const row = rows.get(time);
    elements.publication.textContent =
      row && publicationNames[row.publication]
        ? " · 수급 " + publicationNames[row.publication]
        : "";
    for (const [investor, amount] of readings) {
      const value = row?.[investor];
      amount.textContent =
        value == null ? "자료 없음" : shares.format(value) + "주";
    }
  }
  /**
   * @param {typeof bars} nextBars All exchange times currently loaded in the candle series.
   * @param {Flow['rows']} [earlier] Investor observations from the history page.
   */
  function update(nextBars, earlier = []) {
    displayedBars = nextBars;
    for (const row of earlier) {
      const time = Date.parse(row.date) / 1000;
      // Requests may overlap. Keep every originally issued date intact,
      // including gaps on dates where the source supplied no report.
      if (firstAnalysisTime !== undefined && time >= firstAnalysisTime)
        continue;
      const prior = rows.get(time);
      if (!prior || Date.parse(prior.updatedAt) < Date.parse(row.updatedAt))
        rows.set(time, row);
    }
    const coverage = refreshers.map((refresh) => refresh());
    const notes = ["투자자 수급 (주)", "+ 순매수", "− 순매도"];
    if (coverage.some(({ zero }) => zero)) notes.push("● 0주");
    if (coverage.some(({ gap }) => gap)) notes.push("빈칸은 자료 없음");
    else if (!flow.complete) notes.push("일부 구간만 조회됨");
    if (
      displayedBars.some(
        ({ time }) => rows.get(time)?.publication === "provisional"
      )
    )
      notes.push("잠정치 포함");
    elements.caption.textContent = notes.join(" · ");
    elements.caption.hidden = false;
    if (selectedTime !== undefined) select(selectedTime);
  }
  update(bars);
  return {
    select,
    update,
    /** @param {PointerEvent} event @param {Timestamp} time */
    hit(event, time) {
      const row = rows.get(time);
      if (!row) return false;
      for (const [investor, series] of visible) {
        const value = row[investor];
        if (value !== null && hitsHistogram(event, chart, series, time, value))
          return true;
      }
      return false;
    },
  };
}
