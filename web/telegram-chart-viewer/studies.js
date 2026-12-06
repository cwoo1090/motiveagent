/// <reference path="./standalone.d.ts" />
import { lineColors } from "./indicators.js";
import {
  drawCloud,
  drawPaneTitle,
  drawVolumeProfile,
} from "./study-overlays.js";

/** @typedef {import('../../shared/telegram-chart/contract.ts').PriceChartSnapshot['studies'][number]} Study */
/** @typedef {import('lightweight-charts').IChartApi} Chart */
/** @typedef {import('lightweight-charts').ISeriesApi<'Candlestick'>} Candles */
/** @typedef {{time: import('lightweight-charts').Time}[]} Bars */

const bounded = new Set([
  "stochastic",
  "stochastic_rsi",
  "rsi",
  "rmi",
  "mfi",
  "adx",
  "dmi",
]);
const volumeUnits = new Set([
  "intraday_intensity",
  "chaikin_oscillator",
  "ad_line",
  "obv",
]);
const percentages = new Set([
  "volume_oscillator",
  "williams_r",
  "disparity",
  "trix",
  "price_oscillator",
  "roc",
]);
const zeroGuides = new Set([
  "momentum",
  "volume_oscillator",
  "intraday_intensity",
  "chaikin_oscillator",
  "trix",
  "price_oscillator",
  "macd",
  "roc",
]);
/** @type {Partial<Record<Study['type'], number[]>>} */
const guides = {
  stochastic: [20, 80],
  stochastic_rsi: [20, 80],
  mfi: [20, 80],
  rsi: [30, 70],
  rmi: [30, 70],
  williams_r: [-80, -20],
  bollinger_percent_b: [0, 1],
  cci: [-100, 100],
  disparity: [100],
  adx: [25],
};
const numbers = new Intl.NumberFormat("ko-KR", { maximumSignificantDigits: 5 });
const compact = new Intl.NumberFormat("ko-KR", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const readings = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 8 });
const priceDifferences = new Set(["atr", "macd", "momentum"]);

/**
 * @param {Study} study
 * @param {number} value
 * @param {(formatted: string) => string} withUnit
 * @param {string} volumeUnit
 */
export function formatStudyReading(study, value, withUnit, volumeUnit) {
  const text = readings.format(value);
  if (study.pane === "price" || priceDifferences.has(study.type))
    return withUnit(text);
  if (volumeUnits.has(study.type)) return text + volumeUnit;
  return percentages.has(study.type) ? text + "%" : text;
}

/**
 * @param {Study} study
 * @param {import('lightweight-charts').PriceFormat} priceFormat
 * @returns {import('lightweight-charts').PriceFormat}
 */
function scaleFormat(study, priceFormat) {
  if (study.pane === "price") return priceFormat;
  return {
    type: "custom",
    minMove: 1e-8,
    formatter(value) {
      const formatted =
        volumeUnits.has(study.type) && Math.abs(value) >= 10000
          ? compact.format(value)
          : numbers.format(value);
      return percentages.has(study.type) ? formatted + "%" : formatted;
    },
  };
}

/**
 * @param {number} seed
 * @param {number} index
 * @param {string} key
 */
function seriesColor(seed, index, key) {
  if (key === "up" || key === "span_a") return "#197862";
  if (key === "down" || key === "span_b") return "#ae4d51";
  return lineColors[(seed + index) % lineColors.length] ?? "#6948b0";
}

/**
 * The library draws from each line point to the next supplied point even if
 * there are whitespace rows. Hide the outgoing stroke across a gap and keep
 * isolated observations as dots. No synthetic prices enter the autoscale.
 * @param {Study['series'][number]['points']} points
 * @param {Bars} bars
 * @param {number} [breakBefore] first bar using a different cumulative baseline
 */
export function lineData(points, bars, breakBefore) {
  const strokes = [];
  const isolated = [];
  for (const [i, [index, value]] of points.entries()) {
    const bar = bars[index];
    if (!bar) continue;
    const point = { time: bar.time, value };
    const previous = points[i - 1];
    const next = points[i + 1];
    const nextAdjacent = next?.[0] === index + 1 && next[0] !== breakBefore;
    if (
      (previous?.[0] !== index - 1 || index === breakBefore) &&
      !nextAdjacent
    ) {
      isolated.push(point);
    } else {
      strokes.push(
        next && !nextAdjacent ? { ...point, color: "transparent" } : point
      );
    }
  }
  return { strokes, isolated };
}

/** @typedef {{study: Study, bars: Bars, breakBefore?: number}} StudyView */
/** @typedef {import('lightweight-charts').ISeriesApi<'Line' | 'Histogram'>} StudySeries */

/** @param {Study} study */
function hasStudyData(study) {
  return (
    study.series.some((component) => component.points.length) ||
    Boolean(study.bins?.some((bin) => bin.value > 0)) ||
    Boolean(study.markers?.length)
  );
}

/**
 * @param {Chart} chart
 * @param {Candles} candles
 * @param {Study} issued
 * @param {number} seed
 * @param {Bars} analysisBars
 * @param {import('lightweight-charts').PriceFormat} priceFormat
 * @param {((study: Study, series: StudySeries | undefined) => void) | undefined} setAnnotationSeries
 * @param {StudyView} view
 */
function mountStudy(
  chart,
  candles,
  issued,
  seed,
  analysisBars,
  priceFormat,
  setAnnotationSeries,
  view
) {
  const charts = window.LightweightCharts;
  const lower = issued.pane === "lower";
  const pane = lower ? chart.addPane() : candles.getPane();
  const common = {
    priceFormat: scaleFormat(issued, priceFormat),
    priceLineVisible: false,
    lastValueVisible: false,
  };
  /** @type {Map<string, StudySeries>} */
  const series = new Map();
  /** @type {StudySeries | undefined} */
  let host;
  /** @type {(() => void) | undefined} */
  let detachCloud;
  const pivots =
    issued.type === "williams_fractal"
      ? charts.createSeriesMarkers(candles, [])
      : undefined;

  /** @param {StudyView} current */
  function update({ study, bars, breakBefore }) {
    /** @type {StudySeries | undefined} */
    let nextHost;
    // Keep series (and their pane) in place across prepends and Home. A
    // previously empty line or an isolated point can first appear in history.
    /** @param {string} key @param {import('lightweight-charts').LineData[]} points @param {() => StudySeries} create */
    function setData(key, points, create) {
      let plot = series.get(key);
      if (!plot) {
        if (!points.length) return;
        plot = create();
        series.set(key, plot);
      }
      plot.setData(points);
      if (points.length) nextHost ??= plot;
    }
    for (const [index, component] of study.series.entries()) {
      const { key, kind } = component;
      const color = seriesColor(seed, index, key);
      if (kind === "line") {
        const { strokes, isolated } = lineData(
          component.points,
          bars,
          breakBefore
        );
        setData(key, strokes, () =>
          pane.addSeries(charts.LineSeries, {
            ...common,
            color,
            lineWidth: 1,
            crosshairMarkerVisible: false,
          })
        );
        setData(key + ":isolated", isolated, () =>
          pane.addSeries(charts.LineSeries, {
            ...common,
            color,
            lineVisible: false,
            pointMarkersVisible: true,
            pointMarkersRadius: 2,
            crosshairMarkerVisible: false,
          })
        );
      } else {
        const points = component.points.flatMap(([bar, value]) => {
          const candle = bars[bar];
          if (!candle) return [];
          const point = { time: candle.time, value };
          return [
            kind === "dots"
              ? point
              : { ...point, color: value >= 0 ? "#dc9297" : "#86a8de" },
          ];
        });
        setData(key, points, () =>
          kind === "histogram"
            ? pane.addSeries(charts.HistogramSeries, { ...common, color })
            : pane.addSeries(charts.LineSeries, {
                ...common,
                color,
                lineVisible: false,
                pointMarkersVisible: true,
                pointMarkersRadius: 2,
                crosshairMarkerVisible: false,
              })
        );
      }
    }
    if (host !== nextHost) {
      host = nextHost;
      setAnnotationSeries?.(issued, host);
    }
    if (issued.type === "ichimoku") {
      detachCloud?.();
      detachCloud = drawCloud(chart, candles, study, bars);
    }
    if (pivots) {
      /** @type {import('lightweight-charts').SeriesMarker<import('lightweight-charts').Time>[]} */
      const markers = [];
      for (const { bar, value, kind } of study.markers ?? []) {
        const candle = bars[bar];
        if (candle)
          markers.push({
            time: candle.time,
            price: value,
            position: kind === "high" ? "atPriceTop" : "atPriceBottom",
            // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- Lightweight Charts marker API.
            shape: kind === "high" ? "arrowDown" : "arrowUp",
            color: kind === "high" ? "#a54d45" : "#277c64",
            size: 0.7,
          });
      }
      pivots.setMarkers(markers);
    }
  }
  update(view);
  /** @type {(() => void) | undefined} */
  let detachTitle;
  if (lower && host) {
    const scaleRange = bounded.has(issued.type)
      ? { minValue: 0, maxValue: 100 }
      : issued.type === "williams_r"
        ? { minValue: -100, maxValue: 0 }
        : null;
    pane.priceScale("right").applyOptions({
      scaleMargins: scaleRange
        ? { top: 0, bottom: 0 }
        : { top: 0.23, bottom: 0.09 },
      entireTextOnly: true,
    });
    if (scaleRange)
      host.applyOptions({
        autoscaleInfoProvider: () => ({ priceRange: scaleRange }),
      });
    for (const price of guides[issued.type] ??
      (zeroGuides.has(issued.type) ? [0] : [])) {
      host.createPriceLine({
        price,
        color: "#a5ada8",
        lineStyle: charts.LineStyle.Dashed,
        lineWidth: 1,
        axisLabelVisible: false,
      });
    }
    detachTitle = drawPaneTitle(host, issued.label);
  }
  const detachProfile = issued.bins?.length
    ? drawVolumeProfile(chart, candles, issued.bins, analysisBars)
    : undefined;
  return {
    update,
    remove() {
      if (host) setAnnotationSeries?.(issued, undefined);
      detachCloud?.();
      detachProfile?.();
      detachTitle?.();
      pivots?.detach();
      for (const plot of series.values()) chart.removeSeries(plot);
    },
  };
}

/**
 * @param {{chart: Chart, candles: Candles, bars: Bars, project: (study: Study) => StudyView,
 *   priceFormat: import('lightweight-charts').PriceFormat,
 *   setAnnotationSeries?: (study: Study, series: import('lightweight-charts').ISeriesApi<'Line' | 'Histogram'> | undefined) => void,
 *   formatAt: (ms: number) => string, menu: HTMLElement, figure: HTMLElement, legend: HTMLElement}} options
 */
export function createStudyControl({
  chart,
  candles,
  bars,
  project,
  priceFormat,
  setAnnotationSeries,
  formatAt,
  menu,
  figure,
  legend,
}) {
  let lowerCount = 0;
  let nextColor = 0;
  /** @type {(() => void)[]} */
  const refresh = [];
  /** @param {Study} study @param {boolean} initial */
  function add(study, initial) {
    const index = nextColor++;
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    let selected = initial;
    checkbox.style.setProperty(
      "--line-color",
      seriesColor(index, 0, study.series[0]?.key ?? "")
    );
    const caption = document.createTextNode(study.label);
    label.append(checkbox, caption);
    menu.append(label);

    const key = document.createElement("div");
    key.className = "study-key";
    const name = document.createElement("strong");
    name.textContent = study.label;
    key.append(name);
    /** @type {HTMLElement[]} */
    const components = [];
    for (const [j, component] of study.series.entries()) {
      const item =
        study.series.length === 1 ? name : document.createElement("span");
      components.push(item);
      item.classList.add("study-series");
      item.style.setProperty(
        "--line-color",
        seriesColor(index, j, component.key)
      );
      if (component.kind === "histogram") item.classList.add("histogram");
      if (item !== name) {
        item.textContent = component.label;
        key.append(item);
      }
    }
    if (study.type === "williams_fractal") {
      const description = document.createElement("span");
      description.textContent = `▼ 고점 · ▲ 저점 · ${String(study.parameters.period)}봉 뒤 확정`;
      key.append(description);
    }
    if (study.bins?.length) {
      const description = document.createElement("span");
      description.textContent =
        "막대 길이 = 가격대별 거래량 · 진한 막대 = 최대 거래량";
      key.append(description);
    }
    if (study.anchor) {
      const anchor = document.createElement("span");
      anchor.textContent = "기준 시점 " + formatAt(Date.parse(study.anchor));
      key.append(anchor);
    }
    if (study.pane === "price") legend.append(key);
    else if (study.series.length > 1) {
      name.remove();
      label.insertAdjacentElement("afterend", key);
      key.classList.add("menu-key");
    }
    /** @type {ReturnType<typeof mountStudy> | undefined} */
    let mounted;
    const issuedHasData = hasStudyData(study);
    function update() {
      // A hidden study with existing values is already available in the
      // picker. Defer its historical calculation until the reader enables it.
      const view =
        selected || !issuedHasData ? project(study) : { study, bars };
      const available = hasStudyData(view.study);
      checkbox.disabled = !available;
      checkbox.checked = selected && available;
      caption.textContent =
        study.label + (available ? "" : " · 표시 구간에 값 없음");
      label.hidden = !initial && !checkbox.checked;
      key.hidden = !checkbox.checked;
      for (const [i, component] of components.entries()) {
        component.hidden = !view.study.series[i]?.points.length;
      }
      const wasMounted = Boolean(mounted);
      if (checkbox.checked) {
        if (mounted) mounted.update(view);
        else
          mounted = mountStudy(
            chart,
            candles,
            study,
            index,
            bars,
            priceFormat,
            setAnnotationSeries,
            view
          );
      } else if (mounted) {
        mounted.remove();
        mounted = undefined;
      }
      if (study.pane === "lower" && Boolean(mounted) !== wasMounted) {
        lowerCount += mounted ? 1 : -1;
        chart.panes()[0]?.setStretchFactor(3);
        figure.style.setProperty(
          "--study-height",
          String(lowerCount * 8) + "rem"
        );
      }
    }
    refresh.push(update);
    update();
    checkbox.addEventListener("change", () => {
      selected = checkbox.checked;
      update();
    });
    return checkbox;
  }
  return {
    add,
    update() {
      for (const update of refresh) update();
    },
  };
}
