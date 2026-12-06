import { z } from "zod";
import { stagedAttachment } from "@agent/lib/chat-attachment-data";

const code = z
  .string()
  .trim()
  .min(1)
  .max(16_384)
  .describe(
    'Define decide(context). Read the dictionary with brackets, e.g. symbol = context["symbols"][0], rows = context["history"][symbol], last_close = rows[-1]["close"]. Key targets and positions by the resolved symbol from context["symbols"].'
  );
const strategy = z.string().trim().min(1).max(200);
const parameters = z.record(
  z.string().max(64),
  z.union([z.number(), z.string().max(256), z.boolean()])
);
const feeBps = z.number().min(0).max(1000);
const assumptions = z.string().trim().min(1).max(1200);
const request = z.string().trim().min(1).max(6000);
const observation = z.object({
  name: z.string().trim().min(1).max(64),
  availableAt: z.string().min(1).max(100),
});

const newRun = z.strictObject({
  kind: z.literal("new"),
  strategy,
  request,
  assumptions,
  instruments: z.array(z.string().trim().min(1).max(100)).min(1).max(12),
  from: z.iso.date(),
  through: z.iso.date(),
  historyFrom: z.iso.date().optional(),
  feeBps,
  parameters,
  datasets: z
    .array(observation.strict().extend({ id: z.string().min(1).max(128) }))
    .max(8),
  uploadedTable: observation
    .strict()
    .extend({ path: stagedAttachment })
    .optional(),
  code,
});
const replay = z.strictObject({
  kind: z.literal("replay"),
  runId: z.uuid(),
  strategy,
  request,
  assumptions: assumptions.optional(),
  code: code.optional(),
  parameters: parameters.optional(),
  feeBps: feeBps.optional(),
});

// Function-calling providers need named properties on the root object.
// Validate the chosen operation before it can reach approval or execution.
export const backtestInput = newRun
  .partial()
  .extend({
    runId: replay.shape.runId.optional(),
    kind: z
      .enum(["new", "replay"])
      .describe(
        "For new supply assumptions, instruments, from, through, feeBps and code. For replay supply runId and the requested changes."
      ),
    strategy,
    request,
  })
  .pipe(
    z.discriminatedUnion("kind", [
      newRun.extend({
        parameters: parameters.default({}),
        datasets: newRun.shape.datasets.default([]),
      }),
      replay,
    ])
  );
