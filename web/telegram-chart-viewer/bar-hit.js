/**
 * Hit-test the painted candle or volume column. A time slot also contains empty
 * space above, below and between candles. Touch gets a small finger allowance.
 * @param {PointerEvent} event
 * @param {import("lightweight-charts").IChartApi} chart
 * @param {import("lightweight-charts").ISeriesApi<"Candlestick">} candles
 * @param {import("lightweight-charts").ISeriesApi<"Histogram"> | null} volumes
 * @param {{time: import("lightweight-charts").Time, open: number, high: number, low: number, close: number, volume: number}} bar
 */
export function hitsBar(event, chart, candles, volumes, bar) {
  const scale = chart.timeScale();
  const center = scale.timeToCoordinate(bar.time);
  const pane = candles.getPane().getHTMLElement()?.getBoundingClientRect();
  if (center === null || !pane) return false;
  const x = event.clientX - pane.left;
  const touch = event.pointerType === "touch" ? 6 : 0;
  const spacing = scale.options().barSpacing;

  if (event.clientY < pane.bottom) {
    const y = event.clientY - pane.top;
    const high = candles.priceToCoordinate(bar.high);
    const low = candles.priceToCoordinate(bar.low);
    const open = candles.priceToCoordinate(bar.open);
    const close = candles.priceToCoordinate(bar.close);
    if (high === null || low === null || open === null || close === null)
      return false;
    // The renderer snaps wicks to device pixels; their left edge, not their
    // middle, can fall on the projected time coordinate.
    const ratio = window.devicePixelRatio || 1;
    const pixelCenter = Math.round(center * ratio);
    const wickWidth = Math.max(1, Math.floor(ratio));
    const coefficient =
      1 - (0.4 / Math.PI) * Math.atan(Math.max(0, spacing - 4));
    let bodyWidth = Math.max(
      wickWidth,
      Math.floor(
        (spacing >= 2.5 && spacing <= 4 ? 3 : spacing * coefficient) * ratio
      )
    );
    if (bodyWidth >= 2 && bodyWidth % 2 !== wickWidth % 2) bodyWidth--;
    /** @param {number} width @param {number} top @param {number} bottom */
    function inside(width, top, bottom) {
      const left = pixelCenter - Math.floor(width / 2);
      return (
        (x + touch) * ratio >= left &&
        (x - touch) * ratio < left + width &&
        (y + touch) * ratio >= Math.round(top * ratio) &&
        (y - touch) * ratio < Math.round(bottom * ratio) + 1
      );
    }
    return (
      inside(wickWidth, high, low) ||
      inside(bodyWidth, Math.min(open, close), Math.max(open, close))
    );
  }

  return (
    volumes !== null &&
    bar.volume !== 0 &&
    hitsHistogram(event, chart, volumes, bar.time, bar.volume)
  );
}

/**
 * Test against the series' current pane even after another pane was removed.
 * @param {PointerEvent} event
 * @param {import("lightweight-charts").IChartApi} chart
 * @param {import("lightweight-charts").ISeriesApi<"Histogram">} series
 * @param {import("lightweight-charts").Time} time
 * @param {number} value
 */
export function hitsHistogram(event, chart, series, time, value) {
  const pane = series.getPane().getHTMLElement()?.getBoundingClientRect();
  if (!pane || event.clientY < pane.top || event.clientY >= pane.bottom)
    return false;
  const scale = chart.timeScale();
  const center = scale.timeToCoordinate(time);
  const end = series.priceToCoordinate(value);
  const base = series.priceToCoordinate(0);
  if (center === null || end === null || base === null) return false;
  const x = event.clientX - pane.left;
  const y = event.clientY - pane.top;
  const touch = event.pointerType === "touch" ? 6 : 0;
  if (value === 0 && Math.hypot(x - center, y - base) <= 2.5 + touch)
    return true;
  return (
    Math.abs(x - center) <=
      Math.max(0.5, (scale.options().barSpacing - 1) / 2) + touch &&
    y >= Math.min(end, base) - touch - (value === 0 ? 1 : 0) &&
    y <= Math.max(end, base) + touch + (value === 0 ? 1 : 0)
  );
}
