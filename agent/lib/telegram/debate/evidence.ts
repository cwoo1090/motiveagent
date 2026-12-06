import { sessions } from "eve/server";
import type { CallObservation } from "eve/events";
import { z } from "zod";
import {
  documentReadBySearch,
  filingDocumentSchema,
} from "@agent/lib/filings/filing-evidence";
import { webEvidence } from "@agent/lib/web-evidence";
import {
  availableMarketCandles,
  candleEvidence,
} from "@agent/lib/market-quotes/candles";

import { debateDeliveryReceipt, debatePages } from "../investor-debate";
const fetched = z.object({
  url: z.httpUrl(),
  content: z.string().min(1),
  contentType: z.string(),
  truncated: z.boolean(),
  focus: z.string().optional(),
});
const quote = z.object({
  status: z.literal("available"),
  symbol: z.string(),
  price: z.string(),
  unit: z.string(),
  asOf: z.string().nullable(),
  source: z.object({ url: z.httpUrl() }),
});
const calculation = z.object({ status: z.literal("ok"), result: z.json() });

// A listener's interjection starts a new turn in the same debate. Recover
// the actual completed reads from the session, including offloaded outputs.
export async function debateEvidence(sessionId: string, signal: AbortSignal) {
  const requests = new Map<
    string,
    { name: string; input: CallObservation["input"] }
  >();
  const documents = new Map<string, Set<string>>();
  const quantities: string[] = [];
  const heard: string[] = [];
  function add(url: string, passages: readonly string[]) {
    const seen = documents.get(url) ?? new Set<string>();
    for (const passage of passages) if (passage.trim()) seen.add(passage);
    if (seen.size) documents.set(url, seen);
  }
  for await (const event of sessions
    .attach(sessionId)
    .stream({ follow: false, signal })) {
    if (
      event.type === "call.requested" &&
      event.data.capability.kind === "tool"
    ) {
      requests.set(event.data.callId, {
        name: event.data.capability.name,
        input: event.data.input,
      });
      continue;
    }
    if (event.type !== "call.settled" || event.data.outcome !== "completed")
      continue;
    const request = requests.get(event.data.callId);
    if (!request) continue;
    const output = event.data.output;
    switch (request.name) {
      case "present_debate_round":
        heard.push(
          ...(debateDeliveryReceipt.safeParse(output).data?.delivered ?? [])
        );
        break;
      case "read_debate_sources":
        for (const page of debatePages.safeParse(output).data?.pages ?? [])
          add(
            page.url,
            page.title ? [page.title, ...page.excerpts] : page.excerpts
          );
        break;
      case "web_fetch": {
        const page = fetched.safeParse(output).data;
        if (
          page &&
          !/^%PDF-|^access denied\b|^just a moment\b/iu.test(page.content) &&
          !page.content.includes("\u0000")
        )
          add(page.url, webEvidence(page, page.focus).excerpts);
        break;
      }
      case "read_filing":
      case "search_filings": {
        const doc =
          request.name === "read_filing"
            ? filingDocumentSchema.safeParse(output).data
            : documentReadBySearch(request.input, output);
        if (doc) add(doc.url, doc.passages);
        break;
      }
      case "get_market_quote": {
        const observation = quote.safeParse(output).data;
        if (observation) quantities.push(JSON.stringify(observation));
        break;
      }
      case "get_market_candles": {
        const candles = availableMarketCandles.safeParse(output).data;
        if (candles) quantities.push(JSON.stringify(candleEvidence(candles)));
        break;
      }
      case "run_python": {
        const computed = calculation.safeParse(output).data;
        if (computed)
          quantities.push(
            JSON.stringify({ calculated: computed.result }).slice(0, 2400)
          );
        break;
      }
    }
  }
  return {
    documents: [...documents]
      .map(([url, passages]) => ({ url, passages: [...passages].slice(-6) }))
      .slice(-12),
    quantities: quantities.slice(-8),
    heard: heard.slice(-32),
  };
}
