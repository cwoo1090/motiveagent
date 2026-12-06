import {
  calloutMetrics,
  layoutAnnotationCallouts,
  parseCalloutPosition,
  relativeCalloutPosition,
} from "./annotation-callouts.js";
import { attachDrawing } from "./study-overlays.js";

/** @typedef {import('../../shared/telegram-chart/annotations.ts').ChartAnnotationGroup} Group */
/** @typedef {Group['marks'][number]} Mark */
/** @typedef {import('../../shared/telegram-chart/contract.ts').ChartStudy} Study */
/** @typedef {import('lightweight-charts').ISeriesApi<'Line' | 'Histogram'>} StudySeries */
/** @typedef {import('lightweight-charts').ISeriesApi<'Candlestick'> | StudySeries} DrawingSeries */
/** @typedef {import('../../shared/telegram-chart/contract.ts').PriceChartSnapshot['candles'][number] & {time: import('lightweight-charts').Time, ms: number}} Bar */
/** @typedef {{bar: number, value: number, component?: string}} Vertex */
/** @typedef {{x: number, y: number}} Point */
/** @typedef {Pick<MouseEvent, "clientX" | "clientY">} ClientPoint */
/** @typedef {{key: string, group: Group, mark: Mark, study?: Study, vertices: Vertex[]}} Annotation */
/** @typedef {NonNullable<ReturnType<typeof parseCalloutPosition>>} SavedPosition */
/** @typedef {NonNullable<ReturnType<typeof layoutAnnotationCallouts>[number]>} CalloutBox */
/** @typedef {{annotation: Annotation, points: Point[], labelBox?: CalloutBox, labelBar?: number, paintOrder?: number}} PaintedAnnotation */
/** @typedef {{width: number, height: number}} PaneSize */

const colors = ["#006d65", "#745398", "#92571c", "#3e6492"];
const statuses = { candidate: "후보", confirmed: "확인", observation: "관찰" };

/** @param {Mark} mark @param {Bar[]} bars @param {number | undefined} referencePrice @param {Study | undefined} study */
function vertices(mark, bars, referencePrice, study) {
  /** @param {import('../../shared/telegram-chart/annotations.ts').AnnotationPrice | import('../../shared/telegram-chart/annotations.ts').StudyAnnotationAnchor} source @param {number} bar @returns {Vertex[]} */
  function vertex(source, bar) {
    if ("series" in source) {
      const component = study?.series.find(({ key }) => key === source.series);
      const point = component?.points.find(([index]) => index === source.bar);
      return component && point
        ? [{ bar, value: point[1], component: component.label }]
        : [];
    }
    const value =
      source.field === "referencePrice"
        ? referencePrice
        : bars[source.bar]?.[source.field];
    return value === undefined ? [] : [{ bar, value }];
  }
  switch (mark.kind) {
    case "point":
    case "path": {
      const anchors = mark.kind === "point" ? [mark.anchor] : mark.anchors;
      return anchors.flatMap((anchor) => vertex(anchor, anchor.bar));
    }
    case "level": {
      return [
        ...vertex(mark.price, mark.fromBar),
        ...vertex(mark.price, mark.toBar),
      ];
    }
    default: {
      return [
        ...vertex(mark.upper, mark.fromBar),
        ...vertex(mark.lower, mark.toBar),
      ];
    }
  }
}

/** @param {Point} point @param {Point} start @param {Point} end */
function distance(point, start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = dx * dx + dy * dy;
  const ratio =
    length === 0
      ? 0
      : Math.max(
          0,
          Math.min(
            1,
            ((point.x - start.x) * dx + (point.y - start.y) * dy) / length
          )
        );
  return Math.hypot(
    point.x - start.x - ratio * dx,
    point.y - start.y - ratio * dy
  );
}

/** @param {CanvasRenderingContext2D} ctx @param {PaintedAnnotation} item @param {string} color */
function drawMark(ctx, { annotation, points }, color) {
  const first = points[0];
  const end = points.at(-1);
  if (!first || !end) return;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1;
  ctx.lineJoin = "round";
  if (annotation.group.status === "candidate") ctx.setLineDash([4, 3]);
  if (annotation.mark.kind === "band") {
    const w = Math.max(1, end.x - first.x);
    const h = end.y - first.y || 1;
    ctx.globalAlpha = 0.12;
    ctx.fillRect(first.x, first.y, w, h);
    ctx.globalAlpha = 1;
    ctx.strokeRect(first.x, first.y, w, h);
  } else if (annotation.mark.kind === "point") {
    ctx.beginPath();
    ctx.arc(first.x, first.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.setLineDash([]);
    ctx.strokeStyle = "white";
    ctx.lineWidth = 1;
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
    ctx.stroke();
  }
  ctx.restore();
}

/** @param {PaintedAnnotation} item @param {PaneSize} size */
function visibleAnchor({ annotation, points }, { width, height }) {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last || width < 1 || height < 1) return undefined;
  const kind = annotation.mark.kind;
  if (kind === "level" || kind === "band") {
    if (last.x < 0 || first.x >= width) return undefined;
    // A guide can cross the whole window while both ends are off-screen.
    const edge = points.find((p) => p.y >= 0 && p.y < height);
    return edge ? { x: Math.min(last.x, width - 1), y: edge.y } : undefined;
  } else {
    return points.findLast(
      (p) => p.x >= 0 && p.x < width && p.y >= 0 && p.y < height
    );
  }
}

/** @param {CanvasRenderingContext2D} ctx @param {Point} anchor @param {CalloutBox} box @param {string} color */
function drawLeader(ctx, anchor, box, color) {
  const edgeX = Math.max(box.x, Math.min(anchor.x, box.x + box.width));
  const edgeY = Math.max(box.y, Math.min(anchor.y, box.y + box.height));
  ctx.beginPath();
  ctx.moveTo(edgeX, edgeY);
  ctx.lineTo(anchor.x, anchor.y);
  ctx.strokeStyle = "white";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(anchor.x, anchor.y, 2.5, 0, 2 * Math.PI);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = "white";
  ctx.lineWidth = 1;
  ctx.stroke();
}

/** @param {CanvasRenderingContext2D} ctx @param {CalloutBox} box @param {string} color */
function drawCallout(ctx, box, color) {
  ctx.beginPath();
  ctx.roundRect(box.x + 0.5, box.y + 0.5, box.width - 1, box.height - 1, 4);
  ctx.fillStyle = "#fff";
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.25;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  box.lines.forEach((line, i) => {
    ctx.fillText(
      line,
      box.x + calloutMetrics.paddingX,
      box.y + calloutMetrics.paddingY + (i + 0.5) * calloutMetrics.lineHeight
    );
  });
}

/**
 * @param {import('lightweight-charts').IChartApi} chart
 * @param {import('lightweight-charts').ISeriesApi<'Candlestick'>} candles
 * @param {Bar[]} bars
 * @param {Group[]} groups
 * @param {{referencePrice?: number, studies: Study[], formatAt: (ms: number) => string, price: (value: number) => string, studyValue: (study: Study, value: number) => string, menu: HTMLElement, legend: HTMLElement, onPositionsChange?: (hasPositions: boolean) => void}} options
 */
export function addAnnotations(chart, candles, bars, groups, options) {
  /** @type {Map<Group, PaintedAnnotation[]>} */
  const painted = new Map();
  /** @type {Map<Group, {series: DrawingSeries, annotations: Annotation[], color: string, requestUpdate: () => void}>} */
  const active = new Map();
  // Each issued snapshot is immutable. The group ID and mark index stay the
  // same in the chat embed and the full-page view, including after a history load.
  const path = location.pathname.replace(/\/$/u, "");
  const prefix = `motive:chart-callout:v1:${path}:`;
  /** @type {Set<string>} */
  const keys = new Set();
  /** @type {Storage | undefined} */
  let storage;
  /** @type {Map<string, SavedPosition>} */
  const positions = new Map();
  /** @type {{key: string, position: SavedPosition} | undefined} */
  let preview;
  let gesture = 0;
  /** @type {Map<Study, ((series?: StudySeries) => void)[]>} */
  const studyGroups = new Map();
  const scale = chart.timeScale();
  // Snapshot marks index only the analysis candles. Prepending history
  // changes logical chart indices while keeping each exchange time stable.
  const analysisIndices = new Map(bars.map((bar, i) => [bar.time, i]));

  function redraw() {
    // A series primitive's requestUpdate schedules a redraw of the chart.
    active.values().next().value?.requestUpdate();
  }

  // Sample the plotted series, including any prepended candles. A box can
  // then prefer whitespace without changing the data or price scale.
  /** @param {DrawingSeries} series @param {number} width */
  function plottedInk(series, width) {
    const range = scale.getVisibleLogicalRange();
    if (!range) return [];
    const spans = [];
    const start = Math.max(0, Math.ceil(range.from));
    const step = Math.max(
      1,
      Math.ceil((range.to - start) / Math.max(1, width / 8))
    );
    for (let bar = start; bar <= Math.floor(range.to); bar += step) {
      /** @type {(Pick<Bar, "time"> & Partial<Pick<Bar, "high" | "low"> & import("lightweight-charts").SingleValueData>) | null} */
      const data = series.dataByIndex(bar);
      if (!data) continue;
      const x = scale.timeToCoordinate(data.time);
      if (x === null || x < 0 || x >= width) continue;
      const high = data.high ?? data.value;
      const low = data.low ?? data.value;
      if (high === undefined || low === undefined) continue;
      const a = series.priceToCoordinate(high);
      const b = series.priceToCoordinate(low);
      if (a !== null && b !== null)
        spans.push({ x, top: Math.min(a, b), bottom: Math.max(a, b) });
    }
    return spans;
  }

  /** @param {Group} owner @param {DrawingSeries} host @param {CanvasRenderingContext2D} ctx @param {PaneSize} size */
  function drawPane(owner, host, ctx, size) {
    const pane = host.getPane().paneIndex();
    // Series primitives move with their series. Use one pass for all visible
    // groups in this pane, including price overlays with their own price scale.
    const entries = groups.flatMap((group) => {
      const entry = active.get(group);
      return entry?.series.getPane().paneIndex() === pane
        ? [{ group, ...entry }]
        : [];
    });
    if (entries[0]?.group !== owner) return;
    const labels = [];
    for (const { group, series, annotations, color } of entries) {
      /** @type {PaintedAnnotation[]} */
      const projected = [];
      painted.set(group, projected);
      for (const annotation of annotations) {
        /** @type {Point[]} */
        const points = annotation.vertices.flatMap(({ bar, value }) => {
          const candle = bars[bar];
          const x = candle && scale.timeToCoordinate(candle.time);
          const y = series.priceToCoordinate(value);
          return x == null || y === null ? [] : [{ x, y }];
        });
        const first = points[0];
        const last = points.at(-1);
        if (!first || !last || points.length !== annotation.vertices.length)
          continue;
        const kind = annotation.mark.kind;
        if ((kind === "level" || kind === "band") && last.x === first.x) {
          const halfBar = Math.max(1, scale.options().barSpacing / 2);
          first.x -= halfBar;
          last.x += halfBar;
        }
        const item = { annotation, points };
        projected.push(item);
        drawMark(ctx, item, color);
      }
      // Give each group a first callout before extra marks of another group.
      // The point is usually the dated observation in a multi-mark pattern.
      const candidates = projected
        .toReversed()
        .toSorted(
          (a, b) =>
            Number(b.annotation.mark.kind === "point") -
            Number(a.annotation.mark.kind === "point")
        );
      let rank = 0;
      for (const item of candidates) {
        const anchor = visibleAnchor(item, size);
        if (!anchor) continue;
        const mark = item.annotation.mark;
        const below =
          mark.kind === "band" ||
          (mark.kind === "point" &&
            "field" in mark.anchor &&
            mark.anchor.field === "low");
        const time = scale.coordinateToTime(anchor.x);
        item.labelBar = time == null ? undefined : analysisIndices.get(time);
        labels.push({
          ...anchor,
          text: mark.label,
          below,
          item,
          color,
          rank: rank++,
          position:
            preview?.key === item.annotation.key
              ? preview.position
              : positions.get(item.annotation.key),
        });
      }
    }
    if (!labels.length) return;
    labels.sort((a, b) => a.rank - b.rank);
    ctx.save();
    ctx.setLineDash([]);
    ctx.font = "600 13px system-ui, sans-serif";
    const boxes = layoutAnnotationCallouts(
      labels,
      size.width,
      size.height,
      (text) => ctx.measureText(text).width,
      plottedInk(
        pane === candles.getPane().paneIndex() ? candles : host,
        size.width
      )
    );
    for (const [i, label] of labels.entries()) {
      const box = boxes[i];
      if (!box) continue;
      label.item.labelBox = box;
      drawLeader(ctx, label, box, label.color);
    }
    // The most recently moved card stays reachable if two cards were
    // deliberately parked on top of each other.
    labels.sort((a, b) => (a.position?.order ?? 0) - (b.position?.order ?? 0));
    for (const [i, { item, color }] of labels.entries()) {
      if (item.labelBox) {
        item.paintOrder = i;
        drawCallout(ctx, item.labelBox, color);
      }
    }
    ctx.restore();
  }

  for (const [index, group] of groups.entries()) {
    const color = colors[index % colors.length] ?? "#006d65";
    const study =
      group.study === undefined ? undefined : options.studies[group.study];
    const title = `${group.label} · ${statuses[group.status]}`;
    const menuTitle = study ? `${title} (${study.label})` : title;
    const annotations = group.marks.map((mark, i) => {
      const key = `${prefix}${group.id}:${String(i)}`;
      keys.add(key);
      return {
        key,
        group,
        mark,
        study,
        vertices: vertices(mark, bars, options.referencePrice, study),
      };
    });
    const caption = document.createElement("span");
    caption.textContent = title;
    caption.style.setProperty("--mark-color", color);
    caption.dataset.status = group.status;
    options.legend.append(caption);
    const label = document.createElement("label");
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = true;
    toggle.style.setProperty("--line-color", color);
    label.append(toggle, menuTitle);
    options.menu.append(label);
    /** @type {DrawingSeries | undefined} */
    let host = study ? undefined : candles;
    /** @type {import('lightweight-charts').IPrimitivePaneRenderer} */
    const renderer = {
      draw(target) {
        const series = host;
        if (series)
          target.useMediaCoordinateSpace(({ context, mediaSize }) => {
            drawPane(group, series, context, mediaSize);
          });
      },
    };
    /** @type {(() => void) | undefined} */
    let detach;
    function setVisible() {
      detach?.();
      detach = undefined;
      active.delete(group);
      painted.delete(group);
      toggle.disabled = !host;
      caption.hidden = !host || !toggle.checked;
      if (!host || !toggle.checked) return;
      const series = host;
      detach = attachDrawing(series, renderer, "top", (requestUpdate) => {
        active.set(group, { series, annotations, color, requestUpdate });
      });
    }
    if (study) {
      const bindings = studyGroups.get(study) ?? [];
      bindings.push((series) => {
        host = series;
        setVisible();
      });
      studyGroups.set(study, bindings);
    }
    setVisible();
    toggle.addEventListener("change", setVisible);
  }

  // Each mark has its own entry so that the embedded and full-page viewers
  // can move different boxes independently.
  try {
    storage = window.localStorage;
    for (const key of keys) {
      const position = parseCalloutPosition(storage.getItem(key));
      if (position) positions.set(key, position);
    }
  } catch {
    // Storage may be blocked in embeds. Use the in-memory layout in that case.
  }
  options.onPositionsChange?.(positions.size > 0);
  window.addEventListener("storage", (event) => {
    if (event.storageArea !== storage) return;
    if (event.key === null) positions.clear();
    else if (keys.has(event.key)) {
      const position = parseCalloutPosition(event.newValue);
      if (position) positions.set(event.key, position);
      else positions.delete(event.key);
    } else return;
    options.onPositionsChange?.(positions.size > 0);
    redraw();
  });

  /** A stored study is identified by its snapshot object, so custom periods stay independent. @param {Study} study @param {StudySeries | undefined} series */
  function setStudySeries(study, series) {
    for (const bind of studyGroups.get(study) ?? []) bind(series);
  }

  /** @param {ClientPoint} event */
  function calloutAt(event) {
    /** @type {{item: PaintedAnnotation, box: CalloutBox, pane: ReturnType<DrawingSeries["getPane"]>, area: DOMRect} | undefined} */
    let match;
    for (const [group, items] of painted) {
      const pane = active.get(group)?.series.getPane();
      const area = pane?.getHTMLElement()?.getBoundingClientRect();
      if (
        !pane ||
        !area ||
        event.clientY < area.top ||
        event.clientY >= area.bottom
      )
        continue;
      const x = event.clientX - area.left;
      const y = event.clientY - area.top;
      for (const item of items) {
        const box = item.labelBox;
        if (
          box &&
          x >= box.x &&
          x <= box.x + box.width &&
          y >= box.y &&
          y <= box.y + box.height &&
          (item.paintOrder ?? -1) > (match?.item.paintOrder ?? -1)
        ) {
          match = { item, box, pane, area };
        }
      }
    }
    return match;
  }

  /** @param {ClientPoint} start */
  function beginMove(start) {
    const hit = calloutAt(start);
    if (!hit) return null;
    const { item, box, area, pane } = hit;
    const id = ++gesture;
    const key = item.annotation.key;
    const order =
      1 + Math.max(0, ...Array.from(positions.values(), (p) => p.order));
    const grabX = start.clientX - area.left - box.x;
    const grabY = start.clientY - area.top - box.y;
    return {
      /** @param {ClientPoint} point */
      move(point) {
        if (id !== gesture) return;
        const bounds = pane.getHTMLElement()?.getBoundingClientRect();
        if (!bounds) return;
        const position = relativeCalloutPosition(
          {
            x: point.clientX - bounds.left - grabX,
            y: point.clientY - bounds.top - grabY,
          },
          box,
          chart.paneSize(pane.paneIndex())
        );
        preview = { key, position: { ...position, order } };
        redraw();
      },
      finish() {
        if (id !== gesture) return;
        gesture++;
        if (!preview) return;
        const { position } = preview;
        preview = undefined;
        positions.set(key, position);
        try {
          storage?.setItem(
            key,
            [position.x, position.y, position.order].join(",")
          );
        } catch {
          // Storage may be unavailable or full.
        }
        options.onPositionsChange?.(true);
        redraw();
      },
      cancel() {
        if (id !== gesture) return;
        gesture++;
        if (!preview) return;
        preview = undefined;
        redraw();
      },
    };
  }

  return {
    setStudySeries,
    beginMove,
    /** @param {ClientPoint} event */
    hasCallout: (event) => Boolean(calloutAt(event)),
    resetPositions() {
      gesture++;
      preview = undefined;
      positions.clear();
      try {
        for (const key of keys) storage?.removeItem(key);
      } catch {
        // The in-memory reset also works when browser storage is blocked.
      }
      options.onPositionsChange?.(false);
      redraw();
    },
    /** @param {PointerEvent} event @returns {(Annotation & {inspectionBar?: number}) | undefined} */
    hit(event) {
      const card = calloutAt(event)?.item;
      if (card) return { ...card.annotation, inspectionBar: card.labelBar };
      /** @type {Annotation | undefined} */
      let result;
      /** @type {Annotation | undefined} */
      let pointHit;
      const tolerance = event.pointerType === "touch" ? 10 : 5;
      let closest = tolerance;
      // The cards are drawn over all geometry. A displaced card inspects the
      // candle at its leader, not the unrelated date underneath its text.
      for (const [group, projections] of painted) {
        const pane = active
          .get(group)
          ?.series.getPane()
          .getHTMLElement()
          ?.getBoundingClientRect();
        if (!pane || event.clientY < pane.top || event.clientY >= pane.bottom)
          continue;
        const x = event.clientX - pane.left;
        const y = event.clientY - pane.top;
        for (const { annotation, points } of projections) {
          const first = points[0];
          if (!first) continue;
          if (
            annotation.mark.kind === "point" &&
            Math.hypot(x - first.x, y - first.y) <= Math.min(tolerance, 4)
          )
            pointHit ??= annotation;
          if (annotation.mark.kind === "band") {
            const end = points[1];
            if (
              end &&
              x >= first.x - tolerance &&
              x <= end.x + tolerance &&
              y >= first.y - tolerance &&
              y <= end.y + tolerance
            )
              result ??= annotation;
            continue;
          }
          let previous = first;
          for (const point of points) {
            const d = distance({ x, y }, previous, point);
            if (d <= closest) {
              closest = d;
              result = annotation;
            }
            previous = point;
          }
        }
      }
      return pointHit ?? result;
    },
    /** @param {Bar['time']} time @param {Annotation} hit */
    crosshair(time, hit) {
      const index = analysisIndices.get(time);
      const series = active.get(hit.group)?.series;
      const vertex =
        hit.mark.kind === "level"
          ? hit.vertices[0]
          : hit.vertices.find((item) => item.bar === index);
      return series && vertex ? { series, value: vertex.value } : undefined;
    },
    /** @param {Bar['time']} time @param {Annotation} [hit] */
    describe(time, hit) {
      const index = analysisIndices.get(time);
      if (index === undefined && !hit) return "";
      const notes = hit
        ? [hit]
        : [...active.values()].flatMap(({ annotations }) => {
            // For keyboard inspection and unmarked candles, list only evidence
            // attached to this bar. A level's endpoints need not supply its price.
            const points = annotations.filter(
              ({ mark }) => mark.kind === "point" && mark.anchor.bar === index
            );
            if (points.length) return points;
            return annotations.filter(({ mark }) => {
              if (mark.kind === "path")
                return mark.anchors.some((anchor) => anchor.bar === index);
              if (mark.kind === "level" || mark.kind === "band")
                return mark.fromBar === index || mark.toBar === index;
              return false;
            });
          });
      return notes
        .map(({ group, mark, vertices: anchors, study }) => {
          const bar = bars[group.knownAtBar];
          const value =
            mark.kind === "level"
              ? anchors[0]
              : anchors.find((anchor) => anchor.bar === index);
          const upper = anchors[0];
          const lower = anchors[1];
          /** @param {Vertex} vertex */
          const format = (vertex) => {
            if (!study) return options.price(vertex.value);
            const component =
              study.series.length > 1 && vertex.component
                ? vertex.component + " "
                : "";
            return component + options.studyValue(study, vertex.value);
          };
          const reading =
            mark.kind === "band" && upper && lower
              ? ` ${format(lower)} ~ ${format(upper)}`
              : value
                ? " " + format(value)
                : "";
          const label = mark.label === group.label ? "" : " · " + mark.label;
          return (
            `${group.label} · ${statuses[group.status]}${label}` +
            (study ? " · " + study.label : "") +
            reading +
            (bar ? ` (${options.formatAt(bar.ms)} 기준)` : "")
          );
        })
        .join("\n");
    },
  };
}
