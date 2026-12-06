// Layout and rendering both use pane-local CSS pixels, regardless of screen density.
export const calloutMetrics = { paddingX: 7, paddingY: 4, lineHeight: 16 };

/** @typedef {{ x: number, y: number }} Position */
/** @typedef {{ x: number, y: number, text: string, below?: boolean, position?: Position }} Label */
/** @typedef {{ x: number, y: number, width: number, height: number }} Box */
/** @typedef {{ x: number, top: number, bottom: number }} Ink */
/** @typedef {(text: string) => number} Measure */

const inset = 4;
const gap = 5;
const leaderGap = 14;

/** Store a dragged box as a fraction of the space it can travel in its pane.
 * @param {Position} origin top-left corner in pane pixels
 * @param {Pick<Box, "width" | "height">} box
 * @param {Pick<Box, "width" | "height">} pane */
export function relativeCalloutPosition(origin, box, pane) {
  /** @param {number} coordinate @param {number} travel */
  const fraction = (coordinate, travel) =>
    Math.max(0, Math.min(1, (coordinate - inset) / Math.max(1, travel)));
  return {
    x: fraction(origin.x, pane.width - box.width - 2 * inset),
    y: fraction(origin.y, pane.height - box.height - 2 * inset),
  };
}

/** Read the two pane-relative coordinates and stacking order written on drop.
 * @param {string | null} value */
export function parseCalloutPosition(value) {
  const parts = value?.split(",");
  if (parts?.length !== 3 || parts.some((part) => !part.trim()))
    return undefined;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  const order = Number(parts[2]);
  if (
    x >= 0 &&
    x <= 1 &&
    y >= 0 &&
    y <= 1 &&
    Number.isSafeInteger(order) &&
    order > 0
  )
    return { x, y, order };
  return undefined;
}

/** @param {string} text @param {number} width @param {number} maxLines @param {Measure} measure */
function wrapLabel(text, width, maxLines, measure) {
  const lines = [];
  let remaining = Array.from(text.trim().replace(/\s+/gu, " "));
  while (remaining.length) {
    const whole = remaining.join("");
    if (measure(whole) <= width) {
      lines.push(whole);
      break;
    }
    const suffix = lines.length + 1 === maxLines ? "…" : "";
    let lo = 0;
    let hi = remaining.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (measure(remaining.slice(0, mid).join("") + suffix) <= width) lo = mid;
      else hi = mid - 1;
    }
    if (lo === 0) return [];
    if (suffix) {
      lines.push(remaining.slice(0, lo).join("").trimEnd() + suffix);
      break;
    }
    // Prefer whole words, but allow a long Korean word or a symbol to wrap.
    const space = remaining.slice(0, lo + 1).lastIndexOf(" ");
    const end = space > 0 ? space : lo;
    lines.push(remaining.slice(0, end).join(""));
    remaining = remaining.slice(space > 0 ? end + 1 : end);
  }
  return lines;
}

/** @param {Box} a @param {Box} b */
function overlaps(a, b) {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

/** @param {Box} box @param {Label} anchor */
function coversAnchor(box, anchor) {
  return (
    anchor.x >= box.x - 3 &&
    anchor.x <= box.x + box.width + 3 &&
    anchor.y >= box.y - 3 &&
    anchor.y <= box.y + box.height + 3
  );
}

/** @param {number} y @param {number} height @param {readonly Ink[]} spans */
function coveredInk(y, height, spans) {
  let total = 0;
  for (const { top, bottom } of spans) {
    const overlap = Math.min(y + height, bottom + 3) - Math.max(y, top - 3);
    if (overlap > 0) total += Math.min(overlap, calloutMetrics.lineHeight) + 4;
  }
  // A candle body or line costs space, but dense data must not ban all labels.
  return 8 * Math.sqrt(total);
}

/** @param {Label} anchor @param {Box} target @param {Box} obstacle */
function leaderCrosses(anchor, target, obstacle) {
  const x = Math.max(target.x, Math.min(anchor.x, target.x + target.width));
  const y = Math.max(target.y, Math.min(anchor.y, target.y + target.height));
  if (
    Math.max(x, anchor.x) < obstacle.x ||
    Math.min(x, anchor.x) > obstacle.x + obstacle.width ||
    Math.max(y, anchor.y) < obstacle.y ||
    Math.min(y, anchor.y) > obstacle.y + obstacle.height
  )
    return false;
  // Their bounds intersect. Check that the segment's line also intersects
  // the rectangle, rather than merely cutting across its bounding box corner.
  const dx = x - anchor.x,
    dy = y - anchor.y;
  const centerX = obstacle.x + obstacle.width / 2 - anchor.x;
  const centerY = obstacle.y + obstacle.height / 2 - anchor.y;
  return (
    Math.abs(dy * centerX - dx * centerY) <
    (Math.abs(dy) * obstacle.width + Math.abs(dx) * obstacle.height) / 2
  );
}

/**
 * One pass per pane: groups on moving-average overlays compete with price
 * labels, whereas labels on a separate RSI pane have their own space.
 * In a crowded pane an unplaced label remains available through the legend.
 * @param {readonly Label[]} labels visible anchors, in stable priority order
 * @param {number} width
 * @param {number} height
 * @param {Measure} measure width in the same font used to draw the labels
 * @param {readonly Ink[]} ink sampled visible candle wicks or study points
 * @returns {((Box & { lines: string[] }) | undefined)[]}
 */
export function layoutAnnotationCallouts(
  labels,
  width,
  height,
  measure,
  ink = []
) {
  /** @type {(Box & {anchor: Label})[]} */
  const placed = [];
  const visibleInk = ink
    .filter(
      (s) =>
        Number.isFinite(s.x) &&
        Number.isFinite(s.top) &&
        Number.isFinite(s.bottom)
    )
    .map(({ x, top, bottom }) => ({
      x,
      top: Math.min(top, bottom),
      bottom: Math.max(top, bottom),
    }))
    .filter((s) => s.bottom >= 0 && s.top <= height);
  const { paddingX, paddingY, lineHeight } = calloutMetrics;
  const textWidth = Math.min(
    width - 2 * (inset + paddingX),
    Math.max(100, Math.min(228, width * 0.48))
  );
  const maxLines = Math.min(
    3,
    Math.floor((height - 2 * (inset + paddingY)) / lineHeight)
  );
  /** @param {Label} label */
  function place(label) {
    if (
      textWidth <= 0 ||
      maxLines < 1 ||
      !(label.x >= 0 && label.x < width && label.y >= 0 && label.y < height)
    )
      return undefined;
    const lines = wrapLabel(label.text, textWidth, maxLines, measure);
    if (!lines.length) return undefined;
    const boxWidth = 2 * paddingX + Math.ceil(Math.max(...lines.map(measure)));
    const boxHeight = 2 * paddingY + lines.length * lineHeight;
    if (label.position) {
      const box = {
        x:
          inset + Math.round(label.position.x * (width - boxWidth - 2 * inset)),
        y:
          inset +
          Math.round(label.position.y * (height - boxHeight - 2 * inset)),
        width: boxWidth,
        height: boxHeight,
      };
      placed.push({ ...box, anchor: label });
      return { ...box, lines };
    }
    const right = label.x + leaderGap;
    const left = label.x - leaderGap - boxWidth;
    const preferredX = right + boxWidth <= width - inset ? right : left;
    const above = label.y - leaderGap - boxHeight;
    const below = label.y + leaderGap;
    const preferredY =
      visibleInk.length && preferredX === right
        ? label.y - boxHeight / 2
        : label.below
          ? below
          : above;
    const xs = [
      preferredX,
      preferredX === right ? left : right,
      label.x - boxWidth / 2,
      inset,
      width - inset - boxWidth,
    ];
    const ys = [
      preferredY,
      above,
      below,
      label.y - boxHeight / 2,
      inset,
      height - inset - boxHeight,
    ];
    // Include lanes immediately above and below prior boxes. This lets
    // neighboring candles share a stack without moving any data anchors.
    for (const box of placed)
      ys.push(box.y - gap - boxHeight, box.y + box.height + gap);
    const boundedX = new Set(
      xs.map((x) =>
        Math.max(inset, Math.min(Math.round(x), width - inset - boxWidth))
      )
    );
    let bestScore = Infinity;
    /** @type {Box | undefined} */
    let best;
    for (const x of boundedX) {
      const columnInk = visibleInk.filter(
        (s) => s.x >= x - gap && s.x <= x + boxWidth + gap
      );
      // Try just outside the data envelope in this column before resorting
      // to a distant pane edge. This also works when the price pane is short.
      const rows = columnInk.length
        ? [
            ...ys,
            Math.min(...columnInk.map((s) => s.top)) - gap - boxHeight,
            Math.max(...columnInk.map((s) => s.bottom)) + gap,
          ]
        : ys;
      const boundedY = new Set(
        rows.map((y) =>
          Math.max(inset, Math.min(Math.round(y), height - inset - boxHeight))
        )
      );
      for (const y of boundedY) {
        const box = { x, y, width: boxWidth, height: boxHeight };
        if (
          coversAnchor(box, label) ||
          placed.some((other) => overlaps(box, other))
        )
          continue;
        const dx = Math.max(0, x - label.x, label.x - x - boxWidth);
        const dy = Math.max(0, y - label.y, label.y - y - boxHeight);
        const score =
          Math.hypot(dx, dy) +
          0.16 * Math.abs(y - preferredY) +
          0.12 * Math.abs(x - preferredX) +
          coveredInk(y, boxHeight, columnInk) +
          (labels.some((other) => coversAnchor(box, other)) ? 80 : 0) +
          (placed.some(
            (other) =>
              leaderCrosses(label, box, other) ||
              leaderCrosses(other.anchor, other, box)
          )
            ? 60
            : 0);
        if (score < bestScore) {
          best = box;
          bestScore = score;
        }
      }
    }
    if (!best) return undefined;
    placed.push({ ...best, anchor: label });
    return { ...best, lines };
  }
  // Reserve all user-selected positions before searching for automatic ones,
  // even when a dragged label is last in its group's priority order.
  const manual = new Map(
    labels
      .filter((label) => label.position)
      .map((label) => [label, place(label)])
  );
  return labels.map((label) =>
    label.position ? manual.get(label) : place(label)
  );
}
