/// <reference path="./standalone.d.ts" />
import { createStudyControl, formatStudyReading } from "./studies.js";
import { wireStudyPicker } from "./picker.js";
import { studySelection } from "./study-selection.js";
import { addAnnotations } from "./annotations.js";
import { addInvestorFlow } from "./investor-flow.js";
import { hitsBar } from "./bar-hit.js";
import { wireChartViewport } from "./viewport.js";
import {
  createChartHistory,
  projectStudyHistory,
  wireHistoryGestures,
} from "./history.js";
import { historyWarmupCount } from "./history-studies.js";
import { createVolumePane, lineColors, movingAverage } from "./indicators.js";
/** @typedef {import('../../shared/telegram-chart/contract.ts').PriceChartSnapshot} StoredSnapshot */
/** @typedef {Omit<StoredSnapshot,'source'> & {source: {title: string, url: string | null}}} Snapshot */
/** @typedef {import('lightweight-charts').UTCTimestamp} Timestamp */
/** @typedef {Snapshot['candles'][number] & {time: Timestamp, ms: number}} ChartBar */
/** @param {string} id */
function byId(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element ${id}`);
  return element;
}
// Loaded by the preceding deferred, self-hosted standalone script in index.html.
const charts = window.LightweightCharts;
const up = "#d33946";
const down = "#2862bd";

/**
 * @param {import('lightweight-charts').IChartApi} chart
 * @param {ChartBar[]} allBars
 * @param {number} firstVisible
 * @param {number[]} periods
 * @param {Set<number | undefined>} projectedPeriods
 * @param {boolean} daily
 * @param {import('lightweight-charts').PriceFormat} priceFormat
 */
function addAverages(
  chart,
  allBars,
  firstVisible,
  periods,
  projectedPeriods,
  daily,
  priceFormat
) {
  const offered = [...new Set([...periods, 5, 20, 60])].toSorted(
    (a, b) => a - b
  );
  /** @type {Map<number, HTMLInputElement>} */
  const controls = new Map();
  /** @type {((known: ChartBar[], first: number) => void)[]} */
  const updates = [];
  const legend = byId("study-legend");
  for (const [index, period] of offered.entries()) {
    if (projectedPeriods.has(period)) continue;
    const color = lineColors[index % lineColors.length] ?? "#6948b0";
    const values = movingAverage(allBars, period, firstVisible);
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.disabled = values.length === 0;
    let enabled = periods.includes(period);
    checkbox.checked = enabled && !checkbox.disabled;
    checkbox.style.setProperty("--line-color", color);
    const name = `${String(period)}${daily ? "일" : "분"} 이동평균선`;
    label.append(checkbox, checkbox.disabled ? `${name} · 자료 부족` : name);
    byId("indicator-options").append(label);
    controls.set(period, checkbox);

    const key = document.createElement("div");
    key.className = "study-key";
    key.hidden = !checkbox.checked;
    const keyName = document.createElement("strong");
    keyName.className = "study-series";
    keyName.style.setProperty("--line-color", color);
    keyName.textContent = name;
    key.append(keyName);
    legend.append(key);

    const line = chart.addSeries(charts.LineSeries, {
      color,
      visible: checkbox.checked,
      lineWidth: 1,
      priceFormat,
      lastValueVisible: false,
      priceLineVisible: false,
      crosshairMarkerVisible: false,
    });
    line.setData(values);
    function updateVisibility() {
      key.hidden = !checkbox.checked;
      line.applyOptions({ visible: checkbox.checked });
    }
    const origin = allBars[firstVisible]?.time;
    updates.push((known, first) => {
      // Historical seeds must not fill an intentionally unseeded part of the
      // issued chart. Its visible observations remain exactly as first drawn.
      const prefix =
        origin === undefined
          ? []
          : movingAverage(known, period, first).filter(
              (point) => point.time < origin
            );
      const edge = prefix.at(-1);
      const data =
        edge && values.length && values[0]?.time !== origin
          ? [
              ...prefix.slice(0, -1),
              { ...edge, color: "transparent" },
              ...values,
            ]
          : [...prefix, ...values];
      line.setData(data);
      checkbox.disabled = data.length === 0;
      const checked = enabled && !checkbox.disabled;
      if (checked !== checkbox.checked) {
        checkbox.checked = checked;
        updateVisibility();
      }
      if (label.lastChild)
        label.lastChild.textContent = checkbox.disabled
          ? `${name} · 자료 부족`
          : name;
    });
    checkbox.addEventListener("change", () => {
      enabled = checkbox.checked;
      updateVisibility();
    });
  }
  return {
    controls,
    update(/** @type {ChartBar[]} */ known, /** @type {number} */ first) {
      for (const update of updates) update(known, first);
    },
  };
}

/** @param {PointerEvent} event @param {PointerEvent} start */
function beyondTap(event, start) {
  return (
    Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 8
  );
}

/**
 * @param {import('lightweight-charts').IChartApi} chart
 * @param {import('lightweight-charts').ISeriesApi<'Candlestick'>} candles
 * @param {ReturnType<typeof createVolumePane>} volumes
 * @param {ChartBar[]} bars
 * @param {ChartBar[]} analysisBars
 * @param {ReturnType<typeof wireChartViewport>} viewport
 * @param {() => void} earlierFromKeyboard
 * @param {ReturnType<typeof addInvestorFlow> | undefined} flow
 * @param {ReturnType<typeof addAnnotations> | undefined} annotations
 * @param {(bar: ChartBar) => void} select
 */
function wireControls(
  chart,
  candles,
  volumes,
  bars,
  analysisBars,
  viewport,
  earlierFromKeyboard,
  flow,
  annotations,
  select
) {
  const figure = byId("chart");
  const tooltip = byId("bar-tooltip");
  const draw = byId("draw");
  const guide = byId("draw-guide");
  const scale = chart.timeScale();
  const trend = chart.addSeries(charts.LineSeries, {
    color: "#087c72",
    lineWidth: 2,
    pointMarkersVisible: true,
    pointMarkersRadius: 4,
    lastValueVisible: false,
    priceLineVisible: false,
    crosshairMarkerVisible: false,
    autoscaleInfoProvider: () => null,
  });
  let drawing = false;
  /** @type {{time: Timestamp, value: number}[]} */
  let anchors = [];
  let selected = bars.at(-1)?.time;
  /** @type {string | undefined} */
  let selectedMark;
  let fixedCrosshair = false;
  function dismiss() {
    if (tooltip.hidden) return;
    tooltip.hidden = true;
    figure.setAttribute("aria-describedby", "reference-price draw-guide");
    if (fixedCrosshair) {
      fixedCrosshair = false;
      chart.clearCrosshairPosition();
    }
  }
  function updateGuide() {
    draw.textContent = drawing
      ? "그리기 취소"
      : anchors.length
        ? "추세선 지우기"
        : "추세선 그리기";
    guide.textContent = drawing
      ? anchors.length
        ? "다른 봉에서 끝점을 눌러주세요."
        : "가격 차트에서 추세선의 시작점을 눌러주세요."
      : "";
  }
  draw.toggleAttribute("disabled", bars.length < 2);
  draw.addEventListener("click", () => {
    dismiss();
    drawing = !drawing && !anchors.length;
    anchors = [];
    trend.setData([]);
    updateGuide();
    byId("chart-tools").removeAttribute("open");
    figure.focus({ preventScroll: true });
  });
  updateGuide();
  /** @param {number} index @param {ReturnType<NonNullable<typeof annotations>['hit']>} [mark] */
  function selectAt(index, mark) {
    const bar = bars[index];
    if (!bar || scale.timeToCoordinate(bar.time) === null) {
      dismiss();
      return;
    }
    if (tooltip.hidden || selected !== bar.time) select(bar);
    if (annotations)
      byId("selected-annotation").textContent = annotations.describe(
        bar.time,
        mark
      );
    selected = bar.time;
    if (tooltip.hidden) {
      tooltip.hidden = false;
      figure.setAttribute("aria-describedby", "bar-tooltip");
    }
    selectedMark = mark?.key;
    const target = mark && annotations?.crosshair(bar.time, mark);
    if (target || !mark?.study) {
      chart.setCrosshairPosition(
        target?.value ?? bar.close,
        bar.time,
        target?.series ?? candles
      );
      fixedCrosshair = true;
    } else if (fixedCrosshair) {
      chart.clearCrosshairPosition();
      fixedCrosshair = false;
    }
  }
  /** @param {PointerEvent} event */
  function inspect(event) {
    const bounds = figure.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const pricePane = chart.paneSize(0);
    if (x < 0 || x >= pricePane.width || y < 0) {
      dismiss();
      return;
    }
    const logical = scale.coordinateToLogical(x);
    if (logical === null) {
      dismiss();
      return;
    }
    const mark = !drawing ? annotations?.hit(event) : undefined;
    const markedBar =
      mark?.inspectionBar ??
      (mark?.mark.kind === "point" ? mark.mark.anchor.bar : undefined);
    const index =
      markedBar === undefined
        ? Math.round(logical)
        : bars.length - analysisBars.length + markedBar;
    const bar = bars[index];
    if (!bar) {
      dismiss();
      return;
    }
    if (!drawing) {
      if (
        !mark &&
        !hitsBar(event, chart, candles, volumes.series, bar) &&
        !flow?.hit(event, bar.time)
      ) {
        dismiss();
        return;
      }
      if (
        !tooltip.hidden &&
        selected === bar.time &&
        selectedMark === mark?.key
      )
        dismiss();
      else selectAt(index, mark);
      return;
    }
    if (y >= pricePane.height) return;
    const value = candles.coordinateToPrice(y);
    if (value === null || anchors[0]?.time === bar.time) return;
    anchors.push({ time: bar.time, value });
    trend.setData(anchors.toSorted((a, b) => a.time - b.time));
    if (anchors.length === 2) drawing = false;
    updateGuide();
  }
  // Lightweight Charts treats quick successive taps as a double tap. Record
  // stationary single-pointer releases so both anchors of a line are retained.
  /** @type {PointerEvent | undefined} */
  let press;
  /** @typedef {NonNullable<ReturnType<NonNullable<typeof annotations>['beginMove']>>} Move */
  /** @type {{start: PointerEvent, session: Move, moved: boolean} | undefined} */
  let drag;
  function endDrag(cancel = false) {
    if (!drag) return;
    const { start, session } = drag;
    drag = undefined;
    if (cancel) session.cancel();
    else session.finish();
    delete figure.dataset.calloutCursor;
    if (figure.hasPointerCapture(start.pointerId))
      figure.releasePointerCapture(start.pointerId);
  }
  // Claim a box before the chart's canvas handles its own mouse/touch gestures.
  // Leave the rest of the pane available for panning, zooming and trend lines.
  figure.addEventListener(
    "pointerdown",
    (event) => {
      press = undefined;
      if (!event.isPrimary) {
        dismiss();
        endDrag(true);
        return;
      }
      if (event.button !== 0) return;
      const session = !drawing && annotations?.beginMove(event);
      if (!session) {
        press = event;
        return;
      }
      drag = { start: event, session, moved: false };
      figure.dataset.calloutCursor = "grabbing";
      figure.setPointerCapture(event.pointerId);
      figure.focus({ preventScroll: true });
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true
  );
  if (annotations) {
    // Lightweight Charts also listens for native touch events. Cancel the
    // default page scroll only for a finger that grabbed a callout.
    figure.addEventListener(
      "touchstart",
      (event) => {
        if (drag && event.touches.length === 1) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      { capture: true, passive: false }
    );
  }
  figure.addEventListener(
    "pointermove",
    (event) => {
      if (drag && event.pointerId === drag.start.pointerId) {
        drag.moved ||= beyondTap(event, drag.start);
        if (drag.moved) {
          dismiss();
          drag.session.move(event);
        }
        event.stopImmediatePropagation();
        return;
      }
      if (press && beyondTap(event, press)) {
        dismiss();
        press = undefined;
      }
      if (event.pointerType === "mouse" && event.buttons === 0 && !drawing) {
        if (annotations?.hasCallout(event))
          figure.dataset.calloutCursor = "grab";
        else delete figure.dataset.calloutCursor;
      }
    },
    true
  );
  figure.addEventListener("pointercancel", (event) => {
    if (drag?.start.pointerId === event.pointerId) endDrag(true);
    press = undefined;
    dismiss();
  });
  figure.addEventListener("lostpointercapture", (event) => {
    if (event.target === figure && drag?.start.pointerId === event.pointerId)
      endDrag(true);
  });
  window.addEventListener("blur", () => {
    endDrag(true);
  });
  figure.addEventListener(
    "pointerup",
    (event) => {
      if (drag && event.pointerId === drag.start.pointerId) {
        const moved = drag.moved || beyondTap(event, drag.start);
        if (moved) drag.session.move(event);
        endDrag();
        if (!moved) inspect(event);
        if (event.pointerType === "mouse" && annotations?.hasCallout(event))
          figure.dataset.calloutCursor = "grab";
        event.stopImmediatePropagation();
        return;
      }
      if (
        press &&
        event.pointerId === press.pointerId &&
        !beyondTap(event, press)
      )
        inspect(event);
      press = undefined;
    },
    true
  );
  figure.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") {
      if (!drag) delete figure.dataset.calloutCursor;
    }
  });
  figure.addEventListener("wheel", dismiss, { passive: true });
  figure.addEventListener("blur", dismiss);
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.target instanceof Node && !figure.contains(event.target))
        dismiss();
    },
    true
  );
  figure.tabIndex = 0;
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      endDrag(true);
      dismiss();
    }
  });
  figure.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && drawing) {
      drawing = false;
      anchors = [];
      trend.setData([]);
      updateGuide();
      return;
    }
    if (drawing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (["+", "=", "-", "Home"].includes(event.key)) {
      event.preventDefault();
      dismiss();
      if (event.key === "Home") viewport.resetView();
      else viewport.zoom(event.key === "-" ? 1 / 1.5 : 1.5);
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const priorRange = scale.getVisibleLogicalRange();
    if (!priorRange) return;
    const left = Math.max(
      0,
      Math.min(bars.length - 1, Math.ceil(priorRange.from))
    );
    const right = Math.max(
      left,
      Math.min(bars.length - 1, Math.floor(priorRange.to))
    );
    const selectedIndex = bars.findIndex((bar) => bar.time === selected);
    const startAt = Math.min(right, Math.max(left, selectedIndex));
    // Prepending may change every logical index. Resume from the same date.
    const startTime = bars[startAt]?.time;
    if (event.key === "ArrowLeft" && startAt === 0) earlierFromKeyboard();
    const current = bars.findIndex((bar) => bar.time === startTime);
    const next = Math.max(
      0,
      Math.min(bars.length - 1, current + (event.key === "ArrowLeft" ? -1 : 1))
    );
    const range = scale.getVisibleLogicalRange();
    if (!range) return;
    const distance =
      next - Math.min(range.to - 0.5, Math.max(range.from + 0.5, next));
    if (distance)
      scale.setVisibleLogicalRange({
        from: range.from + distance,
        to: range.to + distance,
      });
    selectAt(next);
  });
  return {
    refresh() {
      draw.toggleAttribute("disabled", bars.length < 2);
      if (anchors.length)
        trend.setData(
          anchors.every((anchor) => anchor.time >= (bars[0]?.time ?? 0))
            ? anchors.toSorted((a, b) => a.time - b.time)
            : []
        );
      if (!tooltip.hidden) {
        const bar = bars.find((candidate) => candidate.time === selected);
        if (bar) select(bar);
        else dismiss();
      }
    },
    isDrawing: () => drawing,
  };
}

/** @param {number} time @returns {time is Timestamp} */
function isChartTime(time) {
  return Number.isSafeInteger(time);
}

/** @param {number} value */
function fractionDigits(value) {
  const [coefficient, exponent] = String(value).split("e");
  return Math.max(
    0,
    (coefficient?.split(".")[1]?.length ?? 0) - Number(exponent ?? 0)
  );
}

/**
 * @param {import("lightweight-charts").ISeriesApi<"Candlestick">} candles
 * @param {ChartBar[]} bars
 * @param {number} referencePrice
 * @param {string} formattedPrice
 * @param {number} minMove
 */
function addReferencePrice(
  candles,
  bars,
  referencePrice,
  formattedPrice,
  minMove
) {
  const title = "관심 가격";
  const color = "#38536f";
  candles.createPriceLine({
    price: referencePrice,
    color,
    lineWidth: 2,
    lineStyle: charts.LineStyle.Dashed,
    title,
  });
  /** @type {import("lightweight-charts").AutoscaleInfoProvider} */
  const fitNearbyPrice = (base) => {
    const info = base();
    if (!info?.priceRange) return info;
    const { minValue, maxValue } = info.priceRange;
    // Include nearby levels, but keep candles readable for distant levels.
    const span = Math.max(maxValue - minValue, minMove);
    if (referencePrice >= minValue - span && referencePrice <= maxValue + span)
      return {
        ...info,
        priceRange: {
          minValue: Math.min(minValue, referencePrice),
          maxValue: Math.max(maxValue, referencePrice),
        },
      };
    return info;
  };
  candles.applyOptions({ autoscaleInfoProvider: fitNearbyPrice });
  const low = Math.min(...bars.map((bar) => bar.low));
  const high = Math.max(...bars.map((bar) => bar.high));
  const position =
    referencePrice < low
      ? " · 조회 구간 저가보다 낮음"
      : referencePrice > high
        ? " · 조회 구간 고가보다 높음"
        : "";
  const legend = byId("reference-price");
  legend.textContent = `${title} ${formattedPrice}${position}`;
  legend.style.color = color;
  legend.hidden = false;
}

/** @param {Snapshot} snapshot */
function render(snapshot) {
  const {
    name,
    interval,
    market,
    timeZone,
    unit,
    movingAverages,
    referencePrice,
    source,
  } = snapshot;
  const daily = interval === "1d";
  const periodName = daily ? "일봉" : "1분봉";
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  /** @param {number} ms */
  const formatAt = (ms) =>
    daily ? day.format(ms) : `${day.format(ms)} ${clock.format(ms)}`;
  // A daily bar belongs to its exchange date even if the UTC date differs.
  // Minute bars retain absolute instants across daylight saving transitions.
  /** @param {Snapshot['candles'][number]} raw @returns {ChartBar} */
  function toBar(raw) {
    const ms = Date.parse(raw.at);
    const time =
      (daily
        ? Date.parse(`${day.format(ms)}T00:00:00Z`)
        : Math.floor(ms / 1000) * 1000) / 1000;
    if (!isChartTime(time)) throw new Error("Invalid candle timestamp");
    return { ...raw, ms, time };
  }
  const allBars = snapshot.candles.map(toBar);
  const start = Date.parse(snapshot.visibleFrom);
  const firstVisible = allBars.findIndex((bar) => bar.ms >= start);
  if (firstVisible < 0) throw new Error("Empty visible range");
  const analysisBars = allBars.slice(firstVisible);
  const bars = analysisBars.slice();
  const first = bars[0];
  const last = bars.at(-1);
  if (!first || !last) throw new Error("Missing chart bars");
  const analysisStart = first.time;
  const analysisEnd = last.time;
  const decimals = unit === "KRW" ? 0 : 2;
  const priceDigits = Math.min(
    8,
    Math.max(
      decimals,
      fractionDigits(referencePrice ?? 0),
      ...bars.flatMap((bar) =>
        [bar.open, bar.high, bar.low, bar.close].map(fractionDigits)
      )
    )
  );
  const prices = new Intl.NumberFormat("ko-KR", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: priceDigits,
  });
  /** @type {import("lightweight-charts").PriceFormatCustom} */
  const priceFormat = {
    type: "custom",
    formatter: (value) => prices.format(value),
    minMove: 10 ** -priceDigits,
  };
  const volume = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 4 });
  /** @param {string} formatted */
  const withUnit = (formatted) =>
    unit === "USD"
      ? `$${formatted}`
      : `${formatted}${unit === "KRW" ? "원" : " pt"}`;
  /** @param {number} n */
  const price = (n) => withUnit(prices.format(n));
  document.title = `${name} ${periodName}`;
  byId("instrument-name").textContent = name;
  byId("latest-price").textContent = price(last.close);
  const previous = allBars.at(-2);
  if (previous && previous.close > 0) {
    const delta = last.close - previous.close;
    const percent = ((Math.abs(delta) / previous.close) * 100).toFixed(2);
    const sign = delta > 0 ? "+" : delta < 0 ? "−" : "";
    const change = byId("price-change");
    change.className = delta < 0 ? "down" : delta > 0 ? "up" : "";
    change.textContent = `직전 봉 대비 ${sign}${price(Math.abs(delta))} (${sign}${percent}%)`;
  }
  byId("chart-title").textContent = periodName;
  const zoneName = market === "KR" ? "한국시간" : "미 동부시간";
  const firstLabel = formatAt(first.ms);
  const lastLabel = formatAt(last.ms);
  byId("coverage").textContent =
    `${firstLabel === lastLabel ? lastLabel : `${firstLabel} ~ ${lastLabel}`} (${zoneName})${snapshot.complete ? "" : " · 일부 구간만 조회됨"}`;
  byId("source").textContent = source.title;
  const sourceUrl = source.url ? new URL(source.url) : null;
  if (sourceUrl?.protocol === "https:")
    byId("source").setAttribute("href", sourceUrl.href);
  const sector = snapshot.sectorPerformance;
  if (sector) {
    const periods = {
      "1d": "1일",
      "1w": "1주",
      "1mo": "1개월",
      "3mo": "3개월",
      "6mo": "6개월",
      "1y": "1년",
    };
    const percent = new Intl.NumberFormat("ko-KR", {
      maximumFractionDigits: 4,
      signDisplay: "exceptZero",
    });
    const fetched = Date.parse(sector.fetchedAt);
    const sourceLink = document.createElement("a");
    sourceLink.textContent = sector.source.title;
    sourceLink.href = sector.source.url;
    sourceLink.rel = "noreferrer";
    const context = byId("sector-performance");
    const value = document.createElement("strong");
    value.textContent = percent.format(sector.changePercent) + "%";
    context.append(
      `${sector.name} 업종 · 최근 ${periods[sector.period]} 수익률 `,
      value
    );
    context.hidden = false;
    const attribution = byId("sector-attribution");
    attribution.append(
      "업종 수익률 자료 제공 ",
      sourceLink,
      ` · ${day.format(fetched)} ${clock.format(fetched)} 조회 (${zoneName})`
    );
    attribution.hidden = false;
  }
  byId("snapshot").hidden = false;
  const tickType = charts.TickMarkType;
  const chart = charts.createChart(byId("chart"), {
    autoSize: true,
    layout: {
      // Chart information credits TradingView without sharing this chart's URL.
      attributionLogo: false,
      background: { type: charts.ColorType.Solid, color: "#ffffff" },
      textColor: "#545d69",
      fontSize: 11,
      panes: { enableResize: false, separatorColor: "#dce3df" },
    },
    localization: {
      locale: "ko-KR",
      /** @param {import("lightweight-charts").Time} time */
      timeFormatter: (time) =>
        daily
          ? new Date(Number(time) * 1000).toISOString().slice(0, 10)
          : formatAt(Number(time) * 1000),
    },
    grid: { vertLines: { visible: false }, horzLines: { color: "#edf1ef" } },
    rightPriceScale: { borderVisible: false, entireTextOnly: true },
    timeScale: {
      borderColor: "#dce3df",
      lockVisibleTimeRangeOnResize: true,
      timeVisible: !daily,
      secondsVisible: false,
      /** @param {import("lightweight-charts").Time} time @param {import("lightweight-charts").TickMarkType} type */
      tickMarkFormatter: (time, type) => {
        const ms = Number(time) * 1000;
        const date = daily
          ? new Date(ms).toISOString().slice(0, 10)
          : day.format(ms);
        if (type === tickType.Year) return date.slice(0, 4);
        if (type === tickType.Month || type === tickType.DayOfMonth || daily)
          return date.slice(5);
        return clock.format(ms);
      },
    },
    handleScroll: { horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { pinch: true },
  });
  const candles = chart.addSeries(charts.CandlestickSeries, {
    upColor: up,
    downColor: down,
    wickUpColor: up,
    wickDownColor: down,
    borderVisible: false,
    priceFormat,
  });
  candles.setData(bars);
  if (referencePrice !== undefined)
    addReferencePrice(
      candles,
      bars,
      referencePrice,
      fractionDigits(referencePrice) > priceDigits
        ? withUnit(String(referencePrice))
        : price(referencePrice),
      priceFormat.minMove
    );
  const volumes = createVolumePane(chart, charts.HistogramSeries, bars);
  const showVolume = byId("show-volume");
  if (!(showVolume instanceof HTMLInputElement))
    throw new Error("Missing volume checkbox");
  showVolume.checked = snapshot.showVolume;
  volumes.setVisible(showVolume.checked);
  showVolume.addEventListener("change", () => {
    volumes.setVisible(showVolume.checked);
  });
  const toolsMenu = byId("chart-tools");
  document.addEventListener("pointerdown", (event) => {
    if (event.target instanceof Node && !toolsMenu.contains(event.target))
      toolsMenu.removeAttribute("open");
  });
  toolsMenu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !toolsMenu.hasAttribute("open")) return;
    toolsMenu.removeAttribute("open");
    toolsMenu.querySelector("summary")?.focus();
  });
  toolsMenu.addEventListener("focusout", (event) => {
    if (
      event.relatedTarget instanceof Node &&
      !toolsMenu.contains(event.relatedTarget)
    )
      toolsMenu.removeAttribute("open");
  });
  const studies = snapshot.studies;
  const projectedPeriods = new Set(
    studies
      .filter((study) => study.type === "sma")
      .map((study) => study.parameters.period)
  );
  const averages = addAverages(
    chart,
    allBars,
    firstVisible,
    movingAverages,
    projectedPeriods,
    daily,
    priceFormat
  );
  const groups = snapshot.annotations ?? [];
  const annotationLegend = byId("annotation-legend");
  const resetPositions = byId("reset-annotation-positions");
  const annotations = groups.length
    ? addAnnotations(chart, candles, analysisBars, groups, {
        studies,
        referencePrice,
        price,
        studyValue: (study, value) =>
          formatStudyReading(
            study,
            value,
            withUnit,
            unit === "POINTS" ? "" : "주"
          ),
        formatAt,
        menu: byId("indicator-options"),
        legend: annotationLegend,
        onPositionsChange(hasPositions) {
          resetPositions.hidden = !hasPositions;
        },
      })
    : undefined;
  if (annotations) {
    annotationLegend.hidden = false;
    byId("callout-guide").hidden = false;
    resetPositions.addEventListener("click", () => {
      annotations.resetPositions();
      toolsMenu.removeAttribute("open");
      toolsMenu.querySelector("summary")?.focus({ preventScroll: true });
    });
  }
  const warmup = historyWarmupCount(studies, movingAverages);
  let knownBars = allBars;
  const observation = snapshot.observedAt
    ? { interval, timeZone, observedAt: Date.parse(snapshot.observedAt) }
    : undefined;
  const studyControl = createStudyControl({
    chart,
    candles,
    bars: analysisBars,
    project: (study) =>
      projectStudyHistory(
        study,
        knownBars,
        bars,
        allBars,
        analysisBars,
        observation
      ),
    priceFormat,
    setAnnotationSeries: annotations?.setStudySeries,
    formatAt,
    menu: byId("indicator-options"),
    figure: byId("chart"),
    legend: byId("study-legend"),
  });
  const refreshPicker = wireStudyPicker(
    studySelection(
      studies,
      averages.controls,
      studyControl.add,
      async (type) => {
        const path = location.pathname.replace(/\/$/u, "");
        const response = await fetch(`${path}/studies/${type}`, {
          headers: chartRequestHeaders(),
          mode: "same-origin",
          credentials: path.startsWith("/charts/") ? "same-origin" : "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
        });
        if (!response.ok) throw new Error("Study unavailable");
        /** @type {Snapshot['studies'][number]} */
        // oxlint-disable-next-line typescript/no-unsafe-assignment
        const study = await response.json();
        if (study.type !== type) throw new Error("Unexpected indicator");
        return study;
      }
    )
  );
  const investorFlow = snapshot.investorFlow;
  const flow =
    investorFlow &&
    addInvestorFlow(investorFlow, analysisBars, chart, {
      figure: byId("chart"),
      menu: byId("indicator-options"),
      caption: byId("flow-caption"),
      tooltip: byId("selected-values"),
      publication: byId("flow-publication"),
    });
  if (investorFlow) {
    const link = byId("flow-source");
    link.textContent = investorFlow.source.title;
    link.setAttribute("href", investorFlow.source.url);
    byId("flow-attribution").hidden = false;
  }
  const scale = chart.timeScale();
  const back = byId("return-to-analysis");
  const notice = byId("history-status");
  const latestChange = byId("price-change");
  const issuedChange = latestChange.textContent;
  const originalCoverage = byId("coverage").textContent;
  const path = location.pathname.replace(/\/$/u, "");
  const historyEnabled =
    path.startsWith("/charts/") || Boolean(window.Telegram?.WebApp.initData);
  const viewport = wireChartViewport(
    scale,
    bars.length,
    Number(document.documentElement.dataset.initialBars) || undefined,
    (atOrigin) => {
      back.hidden = atOrigin;
    },
    () => {
      gestures?.stop();
      history.reset();
    },
    snapshot.annotations
  );
  const history = createChartHistory({
    initial: analysisBars,
    archive: allBars,
    display: bars,
    pageSize: daily ? 60 : 120,
    withFlow: Boolean(flow),
    warmup,
    toBar,
    async load(before, signal) {
      const params = new URLSearchParams({ before, warmup: String(warmup) });
      const response = await fetch(`${path}/history?${params}`, {
        headers: chartRequestHeaders(),
        credentials: "same-origin",
        mode: "same-origin",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal,
      });
      if (!response.ok) throw new Error("History unavailable");
      /** @type {import('../../shared/telegram-chart/history.ts').ChartHistoryPage} */
      // oxlint-disable-next-line typescript/no-unsafe-assignment
      const page = await response.json();
      return page;
    },
    prepend: viewport.prepend,
    setHistoryEnd: viewport.setHistoryEnd,
    redraw(available) {
      knownBars = available;
      candles.setData(bars);
      volumes.update(bars);
      const firstTime = bars[0]?.time;
      averages.update(
        available,
        available.findIndex((bar) => bar.time === firstTime)
      );
      studyControl.update();
      refreshPicker();
      flow?.update(bars);
      controls.refresh();
    },
    updateFlow(rows) {
      flow?.update(bars, rows);
      controls.refresh();
    },
    message(text) {
      notice.textContent = text;
    },
  });
  function updateCoverage() {
    const range = scale.getVisibleLogicalRange();
    if (!range) return;
    const left = bars[Math.max(0, Math.floor(range.from))];
    const right = bars[Math.min(bars.length - 1, Math.ceil(range.to))];
    const latestOffscreen = right && right.time < analysisEnd;
    const browsing =
      left &&
      right &&
      (left.time !== analysisStart || right.time !== analysisEnd);
    if (browsing) {
      const from = formatAt(left.ms);
      const through = formatAt(right.ms);
      byId("coverage").textContent =
        `${from === through ? through : from + " ~ " + through} (${zoneName})`;
    } else byId("coverage").textContent = originalCoverage;
    // The sector's latest period return belongs to the issued chart's last
    // session. It must not look like a return as of an older visible date.
    if (sector) byId("sector-performance").hidden = Boolean(latestOffscreen);
    if (annotations)
      annotationLegend.hidden = Boolean(right && right.time < analysisStart);
    latestChange.textContent = latestOffscreen
      ? [lastLabel + " 기준", issuedChange].filter(Boolean).join(" · ")
      : issuedChange;
  }
  scale.subscribeVisibleLogicalRangeChange(updateCoverage);
  back.addEventListener("click", () => {
    viewport.resetView();
    toolsMenu.removeAttribute("open");
    byId("chart").focus({ preventScroll: true });
  });
  const controls = wireControls(
    chart,
    candles,
    volumes,
    bars,
    analysisBars,
    viewport,
    () => {
      gestures?.key();
    },
    flow,
    annotations,
    (bar) => {
      flow?.select(bar.time);
      byId("selected-time").textContent = `${formatAt(bar.ms)} ${periodName}`;
      for (const field of /** @type {const} */ ([
        "open",
        "high",
        "low",
        "close",
      ]))
        byId(field).textContent = price(bar[field]);
      byId("volume").textContent =
        `${volume.format(bar.volume)}${unit === "POINTS" ? "" : "주"}`;
    }
  );
  const gestures = historyEnabled
    ? wireHistoryGestures(chart, byId("chart"), bars, history, () =>
        controls.isDrawing()
      )
    : null;
  byId("status").hidden = true;
}

function chartRequestHeaders() {
  const launch = window.Telegram?.WebApp.initData;
  return location.pathname.startsWith("/telegram/chart/") && launch
    ? { "x-telegram-init-data": launch }
    : undefined;
}

async function load() {
  try {
    const path = location.pathname.replace(/\/$/u, "");
    window.Telegram?.WebApp.ready();
    const response = await fetch(`${path}/data`, {
      headers: chartRequestHeaders(),
      credentials: path.startsWith("/charts/") ? "same-origin" : "omit",
      mode: "same-origin",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw new Error("Snapshot unavailable");
    // The read-only server validates and projects this JSON through chartSnapshot.
    /** @type {Snapshot} */
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const snapshot = await response.json();
    render(snapshot);
  } catch {
    byId("snapshot").hidden = true;
    byId("status").textContent =
      "차트를 불러올 수 없습니다. 대화에서 차트를 다시 요청해 주세요.";
  }
}
void load();
