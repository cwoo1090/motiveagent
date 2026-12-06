import { z } from "zod";
import type { ChartStudy } from "./contract.ts";

// All indices count from the first visible candle, excluding indicator warm-up.
const index = z.int().nonnegative();
export const annotationLabel = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
export const annotationField = z.enum(["open", "high", "low", "close"]);
const candleAnchor = z.strictObject({
  bar: index,
  field: annotationField,
});
const price = z.union([
  candleAnchor,
  z.strictObject({ field: z.literal("referencePrice") }),
]);
const studyAnchor = z.strictObject({
  bar: index,
  series: z.string().min(1).max(32),
});
const interval = { fromBar: index, toBar: index };
function markSchema<A extends z.ZodType, V extends z.ZodType>(
  anchor: A,
  value: V
) {
  return z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("point"),
      label: annotationLabel,
      anchor,
    }),
    z.strictObject({
      kind: z.literal("path"),
      label: annotationLabel,
      anchors: z.array(anchor).min(2).max(24),
    }),
    z.strictObject({
      kind: z.literal("level"),
      label: annotationLabel,
      ...interval,
      price: value,
    }),
    z.strictObject({
      kind: z.literal("band"),
      label: annotationLabel,
      ...interval,
      lower: value,
      upper: value,
    }),
  ]);
}
const mark = markSchema(candleAnchor, price);
const studyMark = markSchema(studyAnchor, studyAnchor);
const common = {
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u),
  label: annotationLabel,
  status: z.enum(["observation", "candidate", "confirmed"]),
  // First visible bar on which the group’s current interpretation was knowable.
  knownAtBar: index,
};
const priceGroup = z.strictObject({
  ...common,
  study: z.never().optional(),
  marks: z.array(mark).min(1).max(16),
});
const studyGroup = z.strictObject({
  ...common,
  // Snapshot-local index retains the exact requested indicator settings.
  study: index,
  marks: z.array(studyMark).min(1).max(16),
});
export const chartAnnotationGroup = z.union([priceGroup, studyGroup]);
export const maxAnnotationGroups = 8;
export const chartAnnotations = z
  .array(chartAnnotationGroup)
  .max(maxAnnotationGroups)
  .refine(
    (groups) => new Set(groups.map(({ id }) => id)).size === groups.length
  );

export type AnnotationAnchor = z.output<typeof candleAnchor>;
export type AnnotationPrice = z.output<typeof price>;
export type AnnotationMark = z.output<typeof mark>;
export type StudyAnnotationAnchor = z.output<typeof studyAnchor>;
export type StudyAnnotationGroup = z.output<typeof studyGroup>;
export type ChartAnnotationGroup = z.output<typeof chartAnnotationGroup>;

export function studyAnnotationReading(
  study: ChartStudy,
  source: StudyAnnotationAnchor
) {
  const component = study.series.find(({ key }) => key === source.series);
  const observed = component?.points.find(([bar]) => bar === source.bar);
  if (!observed) return undefined;
  // The lagging span is drawn at an earlier bar using a later candle's close.
  const lag =
    study.type === "ichimoku" && source.series === "lagging"
      ? study.parameters.displacement
      : 0;
  if (lag === undefined) return undefined;
  return { value: observed[1], knownAtBar: source.bar + lag };
}

export function annotationsMatchChart(
  groups: ChartAnnotationGroup[],
  candles: readonly Record<AnnotationAnchor["field"], number>[],
  firstVisible: number,
  referencePrice: number | undefined,
  studies: readonly ChartStudy[]
) {
  const visibleCount = candles.length - firstVisible;
  if (firstVisible < 0) return false;
  return groups.every(({ study: studyIndex, knownAtBar, marks }) => {
    if (knownAtBar >= visibleCount) return false;
    const study = studyIndex === undefined ? undefined : studies[studyIndex];
    if (studyIndex !== undefined && !study) return false;
    function valueAt(source: AnnotationPrice | StudyAnnotationAnchor) {
      if ("series" in source) {
        if (!study) return undefined;
        const reading = studyAnnotationReading(study, source);
        return reading && reading.knownAtBar <= knownAtBar
          ? reading.value
          : undefined;
      }
      if (source.field === "referencePrice") return referencePrice;
      if (source.bar > knownAtBar) return undefined;
      return candles[firstVisible + source.bar]?.[source.field];
    }
    return marks.every((item) => {
      if (item.kind === "point") return valueAt(item.anchor) !== undefined;
      if (item.kind === "path")
        return item.anchors.every(
          (point, n) =>
            valueAt(point) !== undefined &&
            point.bar > (item.anchors[n - 1]?.bar ?? -1)
        );
      // Horizontal guides may continue after recognition, without using any
      // later candle as evidence for their price.
      if (item.fromBar > item.toBar || item.toBar >= visibleCount) return false;
      if (item.kind === "level") return valueAt(item.price) !== undefined;
      const lower = valueAt(item.lower);
      const upper = valueAt(item.upper);
      return lower !== undefined && upper !== undefined && lower < upper;
    });
  });
}
