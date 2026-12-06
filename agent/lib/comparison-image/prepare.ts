import { after } from "next/server.js";
import type { ToolContext } from "eve/tools";
import type { JsonValue } from "eve/events";
import type { z } from "zod";
import {
  comparisonImage,
  type comparisonTable,
  type comparisonPresentation,
} from "@shared/chat/comparison-image/contract";
import { registerComparisonImage } from "@db/services/comparison-images";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { renderComparisonImage } from "@db/services/comparison-image/render";
import { calculatedTable, comparisonPrincipal } from "./selection";
export async function prepareComparisonImage(
  context: ToolContext,
  presentation: z.infer<typeof comparisonPresentation>,
  data: z.infer<typeof comparisonTable> | undefined
) {
  const principal = comparisonPrincipal(context);
  const parsed = comparisonImage.safeParse({ ...presentation, data });
  if (!principal || !parsed.success) return {};
  try {
    const scope = scopeFromPrincipal(principal);
    const id = await registerComparisonImage(
      scope,
      context.session.id,
      context.callId,
      parsed.data
    );
    // Start now. The durable spec and read-through render also cover a suspended worker.
    const rendering = renderComparisonImage(scope, id).catch(() => {
      console.warn("[comparison-image] background render deferred");
    });
    try {
      after(rendering);
    } catch {
      /* Standalone Eve workers have no Next request context. */
    }
    return { comparisonImageId: id };
  } catch {
    console.warn("[comparison-image] could not register visual");
    return {};
  }
}

export async function prepareCalculatedImage(
  context: ToolContext,
  presentation: z.infer<typeof comparisonPresentation> | undefined,
  result: JsonValue
) {
  if (!presentation) return {};
  const parsed = calculatedTable.safeParse(result);
  if (!parsed.success)
    return {
      visual_delivery:
        "No image was queued. If the verified values are available, pass their matching columns and complete rows to prepare_comparison_image alongside the answer. No new lookup or calculation is needed.",
    };
  return prepareComparisonImage(context, presentation, parsed.data.table);
}
