// Widths are CSS pixels per time slot, shared by candles and all histograms.
const fullViewSpacing = 18;
const maxZoomSpacing = 26;

/**
 * Logical indices address real bars. Padding a short selection leaves blank
 * space on the canvas without introducing other dates or changing the prices.
 * @param {number} count
 * @param {number} slots
 * @param {number} [center]
 */
export function centeredBarRange(count, slots, center = (count - 1) / 2) {
  const half = (Math.max(1, slots) - 1) / 2;
  const middle =
    slots >= count
      ? (count - 1) / 2
      : Math.max(half, Math.min(center, count - 1 - half));
  return { from: middle - half, to: middle + half };
}

/**
 * @param {import('lightweight-charts').ITimeScaleApi<import('lightweight-charts').Time>} scale
 * @param {number} originalCount
 * @param {number} [initialCount]
 * @param {(atOrigin: boolean) => void} [onViewChanged]
 * @param {() => void} [onReset] Restore the originally loaded series data.
 * @param {import('../../shared/telegram-chart/annotations.ts').ChartAnnotationGroup[]} [annotations]
 */
export function wireChartViewport(
  scale,
  originalCount,
  initialCount = originalCount,
  onViewChanged,
  onReset,
  annotations = []
) {
  const terminalBar = originalCount - Math.min(3, initialCount);
  const hasEndCallout = annotations.some((group) =>
    group.marks.some((mark) => {
      if (mark.kind === "point") return mark.anchor.bar >= terminalBar;
      if (mark.kind === "path")
        return (mark.anchors.at(-1)?.bar ?? -1) >= terminalBar;
      return mark.toBar >= terminalBar;
    })
  );
  let count = originalCount;
  let width = 0;
  let gutter = 0;
  let minSpacing = 0;
  let atOrigin = true;
  let updatingData = false;
  let historyEnd = false;
  function originalRange() {
    // Reserve blank logical slots after the final candle, keeping every bar
    // in the original analysis visible. Sparse charts already have padding.
    const slots = Math.max(
      1,
      initialCount,
      width / fullViewSpacing,
      (Math.min(originalCount, initialCount) * width) / (width - gutter)
    );
    const range = centeredBarRange(originalCount, slots, originalCount - 1);
    const shift = Math.max(
      0,
      originalCount - 1 + (gutter * slots) / width - range.to
    );
    const offset = count - originalCount + shift;
    return { from: range.from + offset, to: range.to + offset };
  }
  /** @param {{from: number, to: number} | null} range */
  function trackRange(range) {
    if (!range || !width || updatingData || scale.width() !== width) return;
    const origin = originalRange();
    // A short analysis uses blank padding. After a prepend, any historical
    // candles occupying that padding also count as browsing outside the analysis.
    const prefixVisible =
      count > originalCount && range.from <= count - originalCount - 1;
    const matches =
      !prefixVisible &&
      Math.abs(range.from - origin.from) < 0.1 &&
      Math.abs(range.to - origin.to) < 0.1;
    if (matches !== atOrigin) {
      atOrigin = matches;
      onViewChanged?.(matches);
    }
    if (historyEnd) updateLeftEdge();
  }
  function resetView() {
    updatingData = true;
    historyEnd = false;
    try {
      onReset?.();
      count = originalCount;
      if (width) {
        configureSpacing();
        scale.setVisibleLogicalRange(originalRange());
      }
    } finally {
      updatingData = false;
    }
    if (!atOrigin) {
      atOrigin = true;
      onViewChanged?.(true);
    }
  }
  /** @param {number} spacing */
  function fixLeftAt(spacing) {
    if (!onReset) return originalCount * fullViewSpacing >= width;
    // Preserve short listings' deliberately blank padding. Where the bars fit,
    // Lightweight Charts clamps an existing overscroll and subsequent drags.
    return historyEnd && count * spacing >= width - 0.01;
  }
  function updateLeftEdge() {
    if (!width) return;
    const options = scale.options();
    const fixLeftEdge = fixLeftAt(options.barSpacing);
    if (fixLeftEdge !== options.fixLeftEdge)
      scale.applyOptions({ fixLeftEdge });
  }
  /** @param {boolean} reached */
  function setHistoryEnd(reached) {
    if (reached === historyEnd) return;
    historyEnd = reached;
    if (!updatingData) updateLeftEdge();
  }
  function configureSpacing() {
    minSpacing = Math.min(fullViewSpacing, (width - gutter) / count);
    // Keep the original short selection's right padding while extending on
    // the left; snapping to the latest bar would shift every visible candle.
    const fitsEdges = originalCount * fullViewSpacing >= width;
    scale.applyOptions({
      minBarSpacing: minSpacing,
      maxBarSpacing: maxZoomSpacing,
      // At initial density a fixed left edge would swallow the first drag
      // when all loaded bars already fit the plot.
      fixLeftEdge: fixLeftAt(Math.max(minSpacing, scale.options().barSpacing)),
      fixRightEdge: !gutter && fitsEdges,
      lockVisibleTimeRangeOnResize: fitsEdges,
    });
  }
  /**
   * Shift both visible logical endpoints by exactly the newly prepended bars.
   * The current width/dates are kept even when a page arrives during a pan.
   * @param {number} addedCount
   * @param {() => void} updateSeries
   */
  function prepend(addedCount, updateSeries) {
    const range = scale.getVisibleLogicalRange();
    updatingData = true;
    try {
      updateSeries();
      count += addedCount;
      if (width) configureSpacing();
      if (range)
        scale.setVisibleLogicalRange({
          from: range.from + addedCount,
          to: range.to + addedCount,
        });
    } finally {
      updatingData = false;
    }
  }
  /** @param {number} nextWidth */
  function resize(nextWidth) {
    if (nextWidth <= 0 || nextWidth === width) return;
    const restoreOrigin = atOrigin;
    width = nextWidth;
    gutter = hasEndCallout && width >= 520 ? Math.min(196, width / 4) : 0;
    configureSpacing();
    if (restoreOrigin) scale.setVisibleLogicalRange(originalRange());
    else if (
      count === originalCount &&
      count * scale.options().barSpacing <= width &&
      !onReset
    ) {
      scale.setVisibleLogicalRange(
        centeredBarRange(count, width / scale.options().barSpacing)
      );
    }
  }
  /** @param {number} factor */
  function zoom(factor) {
    const range = scale.getVisibleLogicalRange();
    if (!width || !range) return;
    const spacing = Math.min(
      maxZoomSpacing,
      Math.max(minSpacing, scale.options().barSpacing * factor)
    );
    scale.setVisibleLogicalRange(
      centeredBarRange(count, width / spacing, (range.from + range.to) / 2)
    );
  }
  // The scale reports a size change while the library is laying out the
  // panes. Wait for the price axis before choosing the available plot width.
  let frame = 0;
  function scheduleResize() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      resize(scale.width());
    });
  }
  scale.subscribeSizeChange(scheduleResize);
  scale.subscribeVisibleLogicalRangeChange(trackRange);
  scheduleResize();
  return { resetView, zoom, prepend, setHistoryEnd };
}
