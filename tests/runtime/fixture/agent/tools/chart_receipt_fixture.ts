import { defineTool } from "eve/tools";
import { z } from "zod";
import { endsChartTurn } from "@shared/chat/chart-reply";

export default defineTool({
  description: "Produce a verified terminal chart in the runtime fixture.",
  inputSchema: z.object({}),
  endsTurn: endsChartTurn,
  execute: () => ({
    status: "chart_ready",
    delivery: "chart_only",
    id: "f8712d81-320d-4001-929c-9ec30646ea51",
    text: "Fixture chart",
  }),
});
