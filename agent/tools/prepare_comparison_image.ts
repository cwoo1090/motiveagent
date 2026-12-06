import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import {
  comparisonPresentation,
  comparisonTable,
} from "@shared/chat/comparison-image/contract";
import {
  comparisonPrincipal,
  sameComparisonTurn,
  canPrepareComparisonImage,
  latestComparisonTable,
} from "@agent/lib/comparison-image/selection";
import { prepareComparisonImage } from "@agent/lib/comparison-image/prepare";

export default defineDynamic((ctx) => {
  if (!comparisonPrincipal(ctx)) return null;
  return {
    prepare_comparison_image: defineTool({
      availableInSubagents: false,
      deferred: !canPrepareComparisonImage(ctx),
      description:
        "Queue one contextual image when already verified rows reveal a useful pattern or gap, even if the direct answer fits in one sentence. Use it when the text would otherwise enumerate the evidence. For lines, grouped or stacked bars, use X/category then same-unit series columns, or x, series and one numeric value in long format. For scatter use X and Y or label, X, Y. Specify exact column names when overriding defaults. Include applicable units and periods. Start alongside other work or the final reply; the chat attaches the image automatically.",
      inputSchema: comparisonPresentation.extend({
        data: comparisonTable.optional(),
      }),
      execute({ data, ...presentation }, execution) {
        return prepareComparisonImage(
          execution,
          presentation,
          data ??
            (sameComparisonTurn(ctx, execution)
              ? latestComparisonTable(ctx)
              : undefined)
        );
      },
      toModelOutput(output) {
        return toolOutput.text(
          output.comparisonImageId
            ? "Comparison image queued for automatic attachment. Send the text answer without an image link."
            : "The data could not be charted. Continue with the text answer."
        );
      },
    }),
  };
});
