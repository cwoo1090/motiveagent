import { openrouter } from "@openrouter/ai-sdk-provider";
import { createEnv } from "@t3-oss/env-nextjs";
import { defineEvalConfig } from "eve/evals";
import { z } from "zod";

const env = createEnv({
  server: {
    OPENINSTINCT_EVAL_JUDGE: z.enum(["openrouter", "gateway"]).optional(),
  },
  experimental__runtimeEnv: {},
});

export default defineEvalConfig({
  judge: {
    model:
      env.OPENINSTINCT_EVAL_JUDGE === "openrouter"
        ? openrouter.evaluationModel("typesafe/jev-1.13")
        : "typesafe-ai/jev",
  },
  maxConcurrency: 4,
  timeoutMs: 180_000,
});
