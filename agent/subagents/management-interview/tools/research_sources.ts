import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import { z } from "zod";
import { exactMarketLabels } from "@shared/market-instruments/catalog";
import { searchPublicSources } from "@agent/tools/exa_search";
import { fetchFreshPage } from "@agent/tools/web_fetch";
import { webEvidence } from "@agent/lib/web-evidence";
import { evidenceRefPrefix } from "@agent/lib/evidence-references";
import {
  interviewLeadershipEntries,
  normalizedInterviewText,
  visibleInterviewText,
  type InterviewEvidence,
} from "@agent/lib/management-interview/evidence";
import {
  classifyInterviewRelease,
  preferInterviewReleases,
} from "@agent/lib/management-interview/releases";
import { readInterviewOpening } from "../lib/opening";
import { interviewBriefingPassages } from "@agent/lib/management-interview/briefing";

const discoveredSources = z.object({
  results: z.array(
    z.object({ url: z.httpUrl(), title: z.string().optional() })
  ),
});

function researchTool(leadership: boolean) {
  return defineTool({
    description: leadership
      ? "Verify the current CEO and executive roster on the issuer’s official leadership pages. Provide the official English issuer name when known."
      : "Find and open official earnings releases for the interview briefing, or answer focused follow-up queries. Provide the issuer’s official English name when known.",
    inputSchema: z.object({
      issuer: z.string().trim().min(1).max(120).optional(),
      queries: z
        .array(
          z.object({
            query: z.string().trim().min(1).max(500),
            focus: z.string().trim().min(1).max(400),
          })
        )
        .min(1)
        .max(2)
        .optional()
        .describe("Focused queries for follow-up questions."),
    }),
    async execute({ issuer, queries }, ctx) {
      const opening = readInterviewOpening(
        ctx.session.auth.current ?? ctx.session.auth.initiator
      );
      if (leadership && !opening) return { evidence: [] };
      const issuerNames = [
        ...new Set([
          opening,
          issuer,
          ...(opening ? (exactMarketLabels(opening) ?? []) : []),
        ]),
      ].flatMap((name) => (name ? [name] : []));
      // Search directories under the shareholder's own spelling. Expand a ticker,
      // and include alternate issuer names when looking for financial releases.
      const subject =
        leadership && opening && !/^[A-Z0-9.-]{1,12}$/u.test(opening)
          ? opening
          : issuerNames.join(" ");
      const lookups =
        opening && subject
          ? [
              leadership
                ? {
                    query: `${subject} CEO chief executive officer official company leadership executive team`,
                    focus:
                      "CEO chief executive officer representative director CFO chief financial officer leadership 대표이사",
                  }
                : {
                    query: `${subject} latest quarterly earnings financial results official company newsroom or investor relations earnings release`,
                    focus:
                      "quarterly results management commentary demand drivers priorities investment outlook 실적 매출 증가 배경 경영진 투자 계획",
                  },
            ]
          : (queries ?? []);
      const discovered = await Promise.all(
        lookups.map(async (query) => searchPublicSources.execute(query, ctx))
      );
      const candidates = [
        ...new Map(
          discovered.flatMap((response, index) =>
            (discoveredSources.safeParse(response).data?.results ?? [])
              .filter(({ url }) => url.startsWith("https://"))
              .slice(0, opening && !leadership ? 5 : 3)
              .map(
                ({ url, title }) =>
                  [
                    url,
                    {
                      title: title ?? new URL(url).hostname,
                      focus: lookups[index]?.focus,
                      kind: opening
                        ? leadership
                          ? "leadership"
                          : "earnings"
                        : "research",
                    } as const,
                  ] as const
              )
          )
        ).entries(),
      ];
      const fetched = await Promise.allSettled(
        candidates.map(async ([url, candidate]) => {
          const page = await fetchFreshPage(
            { url, focus: candidate.focus, format: "markdown", timeout: 15 },
            ctx
          );
          const release =
            candidate.kind === "earnings"
              ? classifyInterviewRelease({ ...page, title: candidate.title })
              : undefined;
          return {
            page,
            title: candidate.title,
            kind: candidate.kind,
            release,
          };
        })
      );
      ctx.abortSignal.throwIfAborted();
      const pages = fetched.flatMap((item) =>
        item.status === "fulfilled" ? [item.value] : []
      );
      const reports = pages.filter((page) => page.kind === "earnings");
      const names = issuerNames.map(normalizedInterviewText);
      const matchingReports = reports.filter(({ title, page }) =>
        names.some((name) =>
          normalizedInterviewText(
            `${title}\n${page.content.slice(0, 2_500)}`
          ).includes(name)
        )
      );
      // An issuer's parallel releases can be published in different languages.
      const relevant = matchingReports.length
        ? reports.filter(({ page }) =>
            matchingReports.some(
              (match) =>
                match.page.url === page.url ||
                (new URL(match.page.url).origin === new URL(page.url).origin &&
                  !/\bsec\.gov$/u.test(new URL(page.url).hostname))
            )
          )
        : reports;
      const latest = preferInterviewReleases(
        relevant,
        new Date().toISOString().slice(0, 10)
      );
      const selected = pages.filter(
        (item) => item.kind !== "earnings" || latest.includes(item)
      );
      const prefix = evidenceRefPrefix(ctx.session.id, ctx.callId);
      let next = 0;
      const evidence: InterviewEvidence[] = [];
      for (const { page, title, kind, release } of selected) {
        const { excerpts } = webEvidence(page, page.focus);
        const passages: Pick<
          InterviewEvidence,
          "excerpt" | "kind" | "topic"
        >[] = interviewLeadershipEntries(excerpts).map((excerpt) => ({
          kind: "leadership",
          excerpt,
        }));
        if (kind === "earnings") {
          for (const entry of interviewBriefingPassages(page.content, excerpts))
            passages.push({ kind, topic: entry.topic, excerpt: entry.excerpt });
        } else if (kind === "research") {
          for (const excerpt of excerpts)
            passages.push({ kind, excerpt: visibleInterviewText(excerpt) });
        }
        for (const passage of passages) {
          const excerpt = passage.excerpt.trim().slice(0, 1_400);
          if (!excerpt) continue;
          evidence.push({
            evidenceId: prefix + String(++next),
            url: page.url,
            label: title.trim().slice(0, 200) || new URL(page.url).hostname,
            kind: passage.kind,
            ...(passage.topic && { topic: passage.topic }),
            excerpt,
            ...(release && { release }),
          });
        }
      }
      return { evidence };
    },
    toModelOutput({ evidence }) {
      return toolOutput.json({ evidence });
    },
  });
}

export default defineDynamic(() => ({
  research_leadership: researchTool(true),
  research_sources: researchTool(false),
}));
