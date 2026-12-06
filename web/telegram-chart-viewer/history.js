import { computeHistoricalStudies } from "./history-studies.js";

/** @typedef {import('../../shared/telegram-chart/contract.ts').PriceChartSnapshot} Snapshot */
/** @typedef {Snapshot['candles'][number] & {time: import('lightweight-charts').UTCTimestamp, ms:number}} Bar */
/** @typedef {NonNullable<Snapshot['investorFlow']>['rows']} FlowRows */
/** @typedef {import('../../shared/telegram-chart/history.ts').ChartHistoryPage} HistoryPage */
/** @typedef {Snapshot['studies'][number]} Study */

/**
 * The historical calculation and the issued projection share the displayed
 * time axis. Only prepend observations, including confirmed fractals, before
 * the answer's original first bar. Keep gaps and missing issued values intact.
 * @param {Study} issued
 * @param {Study} historical indexed from the first displayed bar
 * @param {number} prefixLength
 */
function extendStudyIntoHistory(issued, historical, prefixLength) {
  const series = issued.series.map((original) => {
    const recalculated = historical.series.find((s) => s.key === original.key);
    const previous = recalculated?.points ?? [];
    // OBV and A/D have an arbitrary cumulative zero. Bring the prefix onto
    // the issued baseline using a common observation at the same candle.
    let offset = 0;
    if (issued.type === "obv" || issued.type === "ad_line") {
      const first = original.points[0];
      const common =
        first && previous.find(([i]) => i === first[0] + prefixLength);
      if (first && common) offset = first[1] - common[1];
    }
    /** @type {typeof original.points} */
    const points = [];
    for (const [index, value] of previous) {
      if (index >= prefixLength) break;
      points.push([index, value + offset]);
    }
    for (const [index, value] of original.points)
      points.push([prefixLength + index, value]);
    return { ...original, points };
  });
  const extended = { ...issued, series };
  if (issued.markers || historical.markers) {
    extended.markers = (historical.markers ?? []).filter(
      ({ bar }) => bar < prefixLength
    );
    for (const marker of issued.markers ?? [])
      extended.markers.push({
        ...marker,
        bar: marker.bar + prefixLength,
        confirmedBar: marker.confirmedBar + prefixLength,
      });
  }
  return extended;
}

/**
 * The saved chart and its annotations keep using their original coordinate
 * system. The drawable study alone gets indices covering the additional bars.
 * @param {Study} issued
 * @param {Bar[]} known all contiguous prices, including hidden warmup
 * @param {Bar[]} display currently revealed prices
 * @param {Bar[]} archive the saved prices, including their original warmup
 * @param {Bar[]} initial the original analysis interval
 * @param {Parameters<typeof computeHistoricalStudies>[3]} observation
 */
export function projectStudyHistory(
  issued,
  known,
  display,
  archive,
  initial,
  observation
) {
  const added = display.length - initial.length;
  const first = display[0];
  if (
    added <= 0 ||
    !first ||
    issued.type === "anchored_vwap" ||
    issued.type === "volume_profile"
  )
    return { study: issued, bars: initial };
  // VWAP has a specific cumulative origin. Use the issued calculation for
  // all the saved candles; begin an independent history segment before them.
  const split = issued.type === "vwap" && known[0]?.time !== archive[0]?.time;
  const beforeArchive = split
    ? Math.max(0, display.length - archive.length)
    : 0;
  let original = issued;
  if (split) {
    const savedStart = display[beforeArchive];
    const saved =
      savedStart &&
      computeHistoricalStudies(
        archive,
        savedStart.at,
        [issued],
        observation
      )[0];
    if (saved)
      original = extendStudyIntoHistory(issued, saved, added - beforeArchive);
    if (!beforeArchive) return { study: original, bars: display };
  }
  const [historical] = computeHistoricalStudies(
    known,
    first.at,
    [issued],
    observation
  );
  if (!historical) return { study: issued, bars: initial };
  return {
    study: extendStudyIntoHistory(original, historical, beforeArchive || added),
    bars: display,
    breakBefore: beforeArchive || undefined,
  };
}

/**
 * Keep the original analysis array immutable. Older observations can be
 * re-exposed from this view's cache even after Home restores the issued chart.
 * @param {{
 *  initial: Bar[], archive: Bar[], display: Bar[], pageSize: number, withFlow: boolean, warmup?: number,
 *  toBar: (raw: Snapshot['candles'][number]) => Bar,
 *  load: (before: string, signal: AbortSignal) => Promise<HistoryPage>,
 *  prepend: (count:number, update:()=>void) => void,
 *  redraw: (available: Bar[]) => void, updateFlow: (rows:FlowRows)=>void,
 *  message: (text:string)=>void, setHistoryEnd: (atEnd:boolean)=>void,
 * }} options
 */
export function createChartHistory({
  initial,
  archive,
  display,
  pageSize,
  withFlow,
  warmup = 0,
  toBar,
  load,
  prepend,
  redraw,
  updateFlow,
  message,
  setHistoryEnd,
}) {
  let available = archive;
  // Seed candles participate in calculations but only an explicit price
  // page may extend the time scale. The archive always wins overlapping rows.
  let known = archive;
  const originTime = initial[0]?.time;
  if (originTime === undefined) throw new Error("Missing analysis range");
  let endAt = -Infinity;
  let revision = 0;
  let gesture = 0;
  /** @type {Map<number, AbortController>} */
  const pending = new Map();
  /** @type {Map<number, number>} */
  const lastAttempt = new Map();
  /** @type {Set<number>} */
  const resolved = new Set();
  /** @type {Map<number, Bar>} */
  const retryPages = new Map();
  function begin() {
    gesture++;
  }
  /** @param {Bar} before */
  function reveal(before) {
    if (display[0]?.time !== before.time) return 0;
    const boundary = available.findIndex((bar) => bar.time === before.time);
    const page = available.slice(Math.max(0, boundary - pageSize), boundary);
    if (boundary <= 0 || !page.length) return 0;
    prepend(page.length, () => {
      display.unshift(...page);
      redraw(known);
    });
    return page.length;
  }
  /** @param {Bar} before @param {(added: number)=>void} [after] */
  async function request(before, after) {
    if (pending.has(before.time) || lastAttempt.get(before.time) === gesture)
      return;
    const currentRevision = revision;
    const controller = new AbortController();
    pending.set(before.time, controller);
    lastAttempt.set(before.time, gesture);
    message("이전 데이터를 불러오는 중…");
    try {
      const page = await load(before.at, controller.signal);
      if (currentRevision !== revision) return;
      const earliest = available[0];
      if (!earliest) return;
      const older = page.candles
        .map(toBar)
        .filter((bar) => bar.time < earliest.time);
      if (older.length) available = [...older, ...available];
      const start = available[0]?.time ?? earliest.time;
      let pricesChanged = older.length > 0;
      if (older.length || page.warmupCandles?.length) {
        /** @type {Map<number, Bar>} */
        const seeds = new Map();
        for (const bar of known) {
          if (bar.time >= start) break;
          seeds.set(bar.time, bar);
        }
        for (const raw of page.warmupCandles ?? []) {
          const bar = toBar(raw);
          if (bar.time < start && !seeds.has(bar.time)) {
            seeds.set(bar.time, bar);
            pricesChanged = true;
          }
        }
        known = [...seeds.values()]
          .toSorted((a, b) => a.time - b.time)
          .concat(available);
      }
      if (!page.nextBefore) endAt = available[0]?.time ?? before.time;
      // For a stored page the bars were already on screen before its flow arrived.
      const added = reveal(before);
      if (!added && pricesChanged) redraw(known);
      setHistoryEnd(display[0]?.time === endAt);
      updateFlow(page.investorFlowRows);
      if (page.flowStatus === "unavailable" || page.warmupUnavailable) {
        retryPages.set(before.time, before);
        message(
          page.warmupUnavailable
            ? "이전 지표 계산에 필요한 시세를 불러오지 못했어요. 다시 밀면 재시도해요."
            : "이전 수급을 불러오지 못했어요. 다시 밀면 재시도해요."
        );
      } else {
        retryPages.delete(before.time);
        resolved.add(before.time);
        message(
          page.flowStatus === "partial"
            ? "일부 거래일의 수급 자료가 없어요."
            : !page.nextBefore && !page.candles.length
              ? "더 이전 시세가 없어요."
              : ""
        );
      }
      if (added) after?.(added);
    } catch {
      if (currentRevision !== revision) return;
      const pricesVisible = (display[0]?.time ?? before.time) < before.time;
      if (pricesVisible) retryPages.set(before.time, before);
      message(
        pricesVisible && withFlow
          ? "이전 수급을 불러오지 못했어요. 다시 밀면 재시도해요."
          : pricesVisible
            ? "이전 지표를 불러오지 못했어요. 다시 밀면 재시도해요."
            : "이전 시세를 불러오지 못했어요. 다시 밀면 재시도해요."
      );
    } finally {
      if (pending.get(before.time) === controller) pending.delete(before.time);
    }
  }
  /** @param {(added:number)=>void} afterNetwork */
  function earlier(afterNetwork) {
    const before = display[0];
    if (!before) return;
    const cached = reveal(before);
    setHistoryEnd(display[0]?.time === endAt);
    const remaining = known.length - display.length;
    if (
      cached &&
      ((!withFlow && remaining >= warmup) || resolved.has(before.time))
    ) {
      message("");
      return;
    }
    if (!cached && before.time <= endAt) {
      message("더 이전 시세가 없어요.");
      return;
    }
    void request(before, afterNetwork);
  }
  /** @param {number} fromTime @param {number} toTime */
  function retryVisiblePages(fromTime, toTime) {
    for (const before of retryPages.values()) {
      const boundary = available.findIndex((bar) => bar.time === before.time);
      const oldest = available[Math.max(0, boundary - pageSize)];
      if (oldest && toTime >= oldest.time && fromTime < before.time)
        void request(before);
    }
  }
  function reset() {
    revision++;
    for (const controller of pending.values()) controller.abort();
    pending.clear();
    lastAttempt.clear();
    message("");
    if (display[0]?.time === originTime) return;
    display.splice(0, display.length - initial.length);
    redraw(known);
  }
  return { begin, earlier, retryVisiblePages, reset };
}

/**
 * React to deliberate horizontal navigation. Layout, tooltips, indicator
 * toggles, opening a chart and ordinary page scroll must never fetch history.
 * @param {import('lightweight-charts').IChartApi} chart
 * @param {HTMLElement} figure
 * @param {Bar[]} display
 * @param {ReturnType<typeof createChartHistory>} history
 * @param {()=>boolean} isDrawing
 */
export function wireHistoryGestures(
  chart,
  figure,
  display,
  history,
  isDrawing
) {
  const scale = chart.timeScale();
  let gesture = 0;
  let intentUntil = 0;
  let lastWheel = -Infinity;
  function begin() {
    gesture++;
    history.begin();
    intentUntil = 0;
  }
  /** @param {number} distance */
  function seek(distance) {
    const range = scale.getVisibleLogicalRange();
    if (!range || isDrawing()) return;
    const span = range.to - range.from + 1;
    const left = display[Math.max(0, Math.ceil(range.from))];
    const right = display[Math.min(display.length - 1, Math.floor(range.to))];
    if (left && right) history.retryVisiblePages(left.time, right.time);
    if (range.from > Math.min(10, Math.max(1, span / 5))) return;
    const currentGesture = gesture;
    history.earlier((added) => {
      // A single swipe can end before the price request completes. Apply only
      // its unconsumed leftward motion, and only in the same part of the chart.
      if (!distance || gesture !== currentGesture) return;
      requestAnimationFrame(() => {
        const now = scale.getVisibleLogicalRange();
        if (
          !now ||
          gesture !== currentGesture ||
          Math.abs(now.from - (range.from + added)) > 1
        )
          return;
        const move = Math.min(added, distance / scale.options().barSpacing);
        scale.setVisibleLogicalRange({
          from: now.from - move,
          to: now.to - move,
        });
      });
    });
  }
  // Keep observing inertia for a short period after an actual pan, including
  // drags that started far from the first stored candle.
  let previousFrom = Infinity;
  scale.subscribeVisibleLogicalRangeChange((range) => {
    if (range && range.from < previousFrom && performance.now() < intentUntil)
      seek(0);
    previousFrom = range?.from ?? Infinity;
  });
  /** @type {{id:number,startX:number,startY:number,lastX:number}|undefined} */
  let pointer;
  figure.addEventListener(
    "pointerdown",
    (event) => {
      begin();
      const x = event.clientX - figure.getBoundingClientRect().left;
      pointer =
        event.isPrimary && event.button === 0 && x < chart.paneSize(0).width
          ? {
              id: event.pointerId,
              startX: event.clientX,
              startY: event.clientY,
              lastX: event.clientX,
            }
          : undefined;
    },
    { capture: true }
  );
  figure.addEventListener(
    "pointermove",
    (event) => {
      if (!pointer || pointer.id !== event.pointerId || isDrawing()) return;
      const dx = event.clientX - pointer.startX;
      const dy = event.clientY - pointer.startY;
      const step = event.clientX - pointer.lastX;
      pointer.lastX = event.clientX;
      if (step < 0) intentUntil = 0;
      if (step <= 0 || dx < 5 || dx < Math.abs(dy)) return;
      intentUntil = performance.now() + 800;
      seek(dx);
    },
    { capture: true }
  );
  function release() {
    pointer = undefined;
  }
  document.addEventListener("pointerup", release, { capture: true });
  figure.addEventListener("pointercancel", release, { capture: true });
  figure.addEventListener(
    "wheel",
    (event) => {
      if (
        event.ctrlKey ||
        event.deltaX >= 0 ||
        Math.abs(event.deltaX) < Math.abs(event.deltaY)
      )
        return;
      const now = performance.now();
      if (now - lastWheel > 180) begin();
      lastWheel = now;
      intentUntil = now + 250;
      seek(-event.deltaX * 0.8);
    },
    { capture: true, passive: true }
  );
  return {
    stop() {
      begin();
      release();
      lastWheel = -Infinity;
    },
    key() {
      begin();
      seek(scale.options().barSpacing);
    },
  };
}
