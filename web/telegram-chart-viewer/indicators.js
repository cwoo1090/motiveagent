export const lineColors = [
  "#b15b08",
  "#6948b0",
  "#237b63",
  "#306bb5",
  "#a6407e",
];

/**
 * @template {import("lightweight-charts").Time} T
 * @param {{time: T, close: number}[]} bars
 * @param {number} period
 * @param {number} firstVisible
 */
export function movingAverage(bars, period, firstVisible = 0) {
  const values = [];
  let sum = 0;
  for (const [i, bar] of bars.entries()) {
    sum += bar.close;
    if (i >= period) sum -= bars[i - period]?.close ?? 0;
    if (i >= period - 1 && i >= firstVisible)
      values.push({ time: bar.time, value: sum / period });
  }
  return values;
}

/**
 * @param {import("lightweight-charts").IChartApi} chart
 * @param {typeof import("lightweight-charts").HistogramSeries} histogram
 * @param {{time: import("lightweight-charts").Time, open: number, close: number, volume: number}[]} bars
 */
export function createVolumePane(chart, histogram, bars) {
  /** @type {import("lightweight-charts").ISeriesApi<"Histogram"> | null} */
  let series = null;
  function values() {
    return bars.map((bar) => ({
      time: bar.time,
      value: bar.volume,
      color: bar.close >= bar.open ? "#e89097" : "#86a8de",
    }));
  }
  return {
    get series() {
      return series;
    },
    /** @param {typeof bars} nextBars */
    update(nextBars) {
      bars = nextBars;
      series?.setData(values());
    },
    /** @param {boolean} visible */
    setVisible(visible) {
      if (visible && !series) {
        series = chart.addSeries(
          histogram,
          {
            priceFormat: { type: "volume" },
            priceLineVisible: false,
            lastValueVisible: false,
          },
          chart.panes().length
        );
        if (series.getPane().paneIndex() !== 1) series.getPane().moveTo(1);
        series.setData(values());
        chart.panes()[0]?.setStretchFactor(3);
        series
          .priceScale()
          .applyOptions({ scaleMargins: { top: 0.15, bottom: 0 } });
      } else if (!visible && series) {
        // Removing the last series also removes its pane and separator.
        chart.removeSeries(series);
        series = null;
      }
    },
  };
}
