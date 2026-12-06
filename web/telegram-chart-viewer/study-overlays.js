/** @typedef {import('../../shared/telegram-chart/contract.ts').PriceChartSnapshot['studies'][number]} Study */
/** @typedef {import('lightweight-charts').IChartApi} Chart */
/** @typedef {import('lightweight-charts').ISeriesApi<'Candlestick'>} Candles */
/** @typedef {import('lightweight-charts').IPrimitivePaneRenderer} Renderer */

/**
 * Series primitives follow their series when other panes are moved or removed.
 * @param {Candles | import("lightweight-charts").ISeriesApi<"Line" | "Histogram">} series
 * @param {Renderer} renderer
 * @param {import("lightweight-charts").PrimitivePaneViewZOrder} order
 * @param {(update: () => void) => void} [onAttach]
 */
export function attachDrawing(series, renderer, order = "bottom", onAttach) {
  /** @type {import('lightweight-charts').IPrimitivePaneView[]} */
  const views = [{ zOrder: () => order, renderer: () => renderer }];
  /** @type {import('lightweight-charts').ISeriesPrimitive} */
  const primitive = {
    paneViews: () => views,
    attached({ requestUpdate }) {
      onAttach?.(requestUpdate);
      // A reattached primitive can be the only change to an otherwise idle chart.
      requestUpdate();
    },
  };
  series.attachPrimitive(primitive);
  return () => {
    series.detachPrimitive(primitive);
  };
}

/**
 * @param {import("lightweight-charts").ISeriesApi<"Line" | "Histogram">} series
 * @param {string} label
 */
export function drawPaneTitle(series, label) {
  return attachDrawing(
    series,
    {
      draw(target) {
        target.useMediaCoordinateSpace(({ context }) => {
          context.fillStyle = "#49564f";
          context.font = "600 11px system-ui, sans-serif";
          context.textBaseline = "top";
          context.fillText(label, 6, 2);
        });
      },
    },
    "normal"
  );
}

/**
 * @param {Chart} chart
 * @param {Candles} candles
 * @param {NonNullable<Study['bins']>} bins
 * @param {{ time: import("lightweight-charts").Time }[]} bars
 */
export function drawVolumeProfile(chart, candles, bins, bars) {
  const maximum = Math.max(...bins.map((bin) => bin.value));
  const scale = chart.timeScale();
  const first = bars[0];
  const last = bars.at(-1);
  return attachDrawing(candles, {
    draw(target) {
      if (!first || !last || maximum <= 0) return;
      const start = scale.timeToCoordinate(first.time);
      const end = scale.timeToCoordinate(last.time);
      if (start === null || end === null) return;
      const half = scale.options().barSpacing / 2;
      target.useMediaCoordinateSpace(({ context, mediaSize }) => {
        // These bins quantify only the original analysis interval. A profile
        // should disappear when the entire viewport predates its first bar.
        const left = Math.max(0, start - half);
        const right = Math.min(mediaSize.width, end + half);
        if (right <= left) return;
        for (const bin of bins) {
          if (bin.value <= 0) continue;
          const top = candles.priceToCoordinate(bin.top);
          const bottom = candles.priceToCoordinate(bin.bottom);
          if (top === null || bottom === null) continue;
          const width = (bin.value / maximum) * (right - left) * 0.32;
          context.fillStyle =
            bin.value === maximum
              ? "rgba(89, 74, 157, 0.34)"
              : "rgba(89, 74, 157, 0.16)";
          context.fillRect(
            right - width,
            top,
            width,
            Math.max(1, bottom - top - 1)
          );
        }
      });
    },
  });
}

/**
 * @param {Chart} chart
 * @param {Candles} candles
 * @param {Study} study
 * @param {{ time: import("lightweight-charts").Time }[]} bars
 */
export function drawCloud(chart, candles, study, bars) {
  const spanB = new Map(study.series.find((s) => s.key === "span_b")?.points);
  const pairs = new Map(
    study.series
      .find((s) => s.key === "span_a")
      ?.points.flatMap(([index, a]) => {
        const b = spanB.get(index);
        return b === undefined ? [] : [[index, { a, b }]];
      })
  );
  const time = chart.timeScale();
  return attachDrawing(candles, {
    draw(target) {
      const range = time.getVisibleLogicalRange();
      const original = bars[0] && time.timeToIndex(bars[0].time);
      if (!range || original == null) return;
      target.useMediaCoordinateSpace(({ context }) => {
        /** @param {{x: number, a: number, b: number}} left @param {{x: number, a: number, b: number}} right */
        function fill(left, right) {
          context.fillStyle =
            left.b + right.b > left.a + right.a
              ? "rgba(35, 135, 110, 0.20)"
              : "rgba(207, 91, 83, 0.19)";
          context.beginPath();
          context.moveTo(left.x, left.a);
          context.lineTo(right.x, right.a);
          context.lineTo(right.x, right.b);
          context.lineTo(left.x, left.b);
          context.closePath();
          context.fill();
        }

        /** @type {{ x: number, a: number, b: number } | undefined} */
        let left;
        for (
          let index = Math.max(0, Math.floor(range.from - original) - 1);
          index <=
          Math.min(bars.length - 1, Math.ceil(range.to - original) + 1);
          index++
        ) {
          const pair = pairs.get(index);
          const bar = bars[index];
          const x = bar ? time.timeToCoordinate(bar.time) : null;
          const a = pair ? candles.priceToCoordinate(pair.a) : null;
          const b = pair ? candles.priceToCoordinate(pair.b) : null;
          if (x === null || a === null || b === null) {
            left = undefined;
            continue;
          }
          const right = { x, a, b };
          if (left) {
            const before = left.a - left.b;
            const after = right.a - right.b;
            if (before * after < 0) {
              const fraction = before / (before - after);
              const y = left.a + (right.a - left.a) * fraction;
              const cross = {
                x: left.x + (right.x - left.x) * fraction,
                a: y,
                b: y,
              };
              fill(left, cross);
              fill(cross, right);
            } else {
              fill(left, right);
            }
          }
          left = right;
        }
      });
    },
  });
}
