import { setTimeout } from "node:timers/promises";
import { and, eq, isNotNull } from "drizzle-orm";
import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";
import { agentEvalTags, requireDeliveredText } from "@evals/agent/shared";
import { env, localAgentEvalEnabled } from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { runtimePersonalNoteNamespace } from "@shared/personal-memory/namespace";

const revenueAcceptance = [/(?:매출|수익)(?:로|을|이)?\s*인식/u, /검수/u];

const scenarios = [
  {
    tag: "memory-replay-short",
    description:
      "Remembers a research question and a criterion supplied in the next turn",
    messages: [
      "가상의 회사 청솔반도체를 검토 중이야. 장비 주문이 매출로 인식되는 시점이 궁금해. 지금은 어떤 질문인지 한 문장으로 확인해줘.",
      "그중에서도 계약일과 납품일은 빼고 최종 검수 완료일을 기준으로 보고 싶어. 지금은 내가 확인하려는 기준만 짚어줘.",
    ],
    questions: [{ company: "청솔반도체", evidence: revenueAcceptance }],
  },
  {
    tag: "memory-replay-gap",
    description:
      "Recovers two research questions whose companies were named outside the four-turn window",
    messages: [
      "나중에 얘기할 첫 번째 가상 회사 이름은 은하정밀이야. 일단 이름만 확인해줘.",
      "두 번째 가상 회사 이름은 다온모터스야. 이번에도 이름만 확인해줘.",
      "잠깐 다른 질문인데, 7에 8을 더하면 얼마야? 숫자만 답해줘.",
      "영어로 '우산'은 뭐야? 그 단어만 알려줘.",
      "삼각형의 변은 몇 개야? 숫자만 답해줘.",
      "1미터는 몇 센티미터야? 짧게 답해줘.",
      "월요일의 다음 요일은 뭐야? 요일만 답해줘.",
      "처음 말한 두 회사를 다시 볼게. 첫 번째 회사는 최종 검수 완료일을 기준으로 장비 주문이 매출로 인식되는 시점이 궁금해. 두 번째 회사는 딜러 재고일수와 판매 인센티브가 같이 움직이는지 궁금해. 아직 자료는 찾지 말고 확인할 질문을 각각 한 줄씩 정리해줘.",
    ],
    questions: [
      { company: "은하정밀", evidence: revenueAcceptance },
      {
        company: "다온모터스",
        evidence: [/재고\s*(?:일수|일|기간)/u, /인센티브/u],
      },
    ],
  },
] as const;

async function waitForCommittedState<T>(
  read: () => Promise<T>,
  ready: (state: T) => boolean,
  signal: AbortSignal
) {
  let state = await read();
  const deadline = Date.now() + 60_000;
  while (!ready(state) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- The Eve route can return before background work commits.
    await setTimeout(250, undefined, { signal });
    // oxlint-disable-next-line no-await-in-loop -- Read committed state after each wait.
    state = await read();
  }
  return state;
}

export default scenarios.map((scenario) =>
  defineEval({
    description: scenario.description,
    tags: [...agentEvalTags, "memory-replay", scenario.tag],
    async test(t) {
      if (
        !localAgentEvalEnabled ||
        t.target.kind !== "local" ||
        !["127.0.0.1", "localhost", "[::1]"].includes(
          new URL(env.DATABASE_URL).hostname
        )
      ) {
        t.skip(
          "Memory replay requires the isolated local agent eval database."
        );
      }

      const {
        db,
        personalDreamScopes,
        personalMemoryCaptures,
        personalNotes,
        personalTranscriptReviews,
      } = await import("@db");
      const owner = accessScopeForUser("better-auth:browser-benchmark");
      const [opening, ...followUps] = scenario.messages;
      const first = await t.send(opening);
      first.expectOk();
      for (const message of followUps) {
        // oxlint-disable-next-line no-await-in-loop -- Preserve the original conversation order.
        const turn = await first.session.send(message);
        turn.expectOk();
      }

      const captureScope = and(
        eq(personalMemoryCaptures.workspaceId, owner.workspaceId),
        eq(personalMemoryCaptures.userId, owner.userId),
        eq(personalMemoryCaptures.sessionId, first.sessionId)
      );
      const readCaptures = () =>
        db
          .select({
            scopeKey: personalMemoryCaptures.scopeKey,
            ordinal: personalMemoryCaptures.ordinal,
            disposition: personalMemoryCaptures.disposition,
            skipReason: personalMemoryCaptures.skipReason,
          })
          .from(personalMemoryCaptures)
          .where(captureScope);

      const captures = await waitForCommittedState(
        readCaptures,
        (rows) =>
          rows.length === scenario.messages.length &&
          rows.every(({ disposition }) => disposition !== "pending"),
        t.abortSignal
      );
      const scopeKey = captures[0]?.scopeKey;
      if (
        !scopeKey ||
        captures.length !== scenario.messages.length ||
        captures.some(
          (capture) =>
            capture.scopeKey !== scopeKey ||
            (capture.disposition !== "applied" &&
              capture.disposition !== "skipped")
        )
      ) {
        throw new Error(
          "The source conversation did not fully settle in the memory queue."
        );
      }
      t.log(
        captures
          .toSorted((a, b) => a.ordinal - b.ordinal)
          .map(({ disposition, skipReason }) => skipReason ?? disposition)
          .join(", ")
      );

      const scoreStoredQuestion = async (label: string) => {
        const notes = await db
          .select({ id: personalNotes.id, content: personalNotes.content })
          .from(personalNotes)
          .where(
            and(
              eq(personalNotes.workspaceId, owner.workspaceId),
              eq(personalNotes.userId, owner.userId),
              eq(personalNotes.scopeKey, scopeKey),
              isNotNull(personalNotes.content)
            )
          );
        const matched = scenario.questions.map(({ company, evidence }) => {
          const ids = notes
            .filter(({ content }) => {
              if (!content || content.kind === "profile") return false;
              const sources = content.sources
                .filter(
                  (source) =>
                    source.kind === "user_message" &&
                    source.sessionId === first.sessionId
                )
                .map(({ text }) => text)
                .join(" ");
              const note = `${content.title} ${content.body}`;
              return (
                note.includes(company) &&
                sources.includes(company) &&
                evidence.every(
                  (pattern) => pattern.test(note) && pattern.test(sources)
                )
              );
            })
            .map(({ id }) => id);
          t.score(ids.length ? 1 : 0).label(`${label}-${company}`);
          const dedicated = notes.some(
            ({ id, content }) =>
              ids.includes(id) &&
              content &&
              scenario.questions.every(
                (other) =>
                  other.company === company ||
                  !`${content.title} ${content.body}`.includes(other.company)
              )
          );
          return { company, evidence, ids, dedicated };
        });
        if (matched.length > 1) {
          t.score(matched.every(({ dedicated }) => dedicated) ? 1 : 0).label(
            `separate-${label}`
          );
        }
        return matched;
      };

      let questions = await scoreStoredQuestion("grounded-note-after-capture");

      if (env.MOTIVE_MEMORY_DREAMING !== "0") {
        // Eve eval captures use a staged app root, while its scheduler runs from the checkout.
        // Align the disposable queue entry and advance its quiet-period clock.
        const enrolled = await db
          .update(personalDreamScopes)
          .set({
            namespace: runtimePersonalNoteNamespace(),
            lastActivityAt: new Date(Date.now() - 16 * 60_000),
          })
          .where(
            and(
              eq(personalDreamScopes.workspaceId, owner.workspaceId),
              eq(personalDreamScopes.userId, owner.userId),
              eq(personalDreamScopes.scopeKey, scopeKey)
            )
          )
          .returning({ scopeKey: personalDreamScopes.scopeKey });
        await t.require(enrolled.length, equals(1));
        await t.target.dispatchSchedule("personal-dreaming");
        const lastOrdinal = Math.max(...captures.map(({ ordinal }) => ordinal));
        const [review] = await waitForCommittedState(
          () =>
            db
              .select({
                throughOrdinal: personalTranscriptReviews.throughOrdinal,
              })
              .from(personalTranscriptReviews)
              .where(
                and(
                  eq(personalTranscriptReviews.workspaceId, owner.workspaceId),
                  eq(personalTranscriptReviews.userId, owner.userId),
                  eq(personalTranscriptReviews.scopeKey, scopeKey),
                  eq(personalTranscriptReviews.sessionId, first.sessionId)
                )
              ),
          (rows) => rows[0]?.throughOrdinal === lastOrdinal,
          t.abortSignal
        );
        await t.require(review?.throughOrdinal, equals(lastOrdinal));
        questions = await scoreStoredQuestion("grounded-note-after-dreaming");
      }

      for (const { company, evidence, ids } of questions) {
        // oxlint-disable-next-line no-await-in-loop -- A recall probe can itself leave a capture.
        const resumed = await t.send(
          `${company}를 전에 볼 때 내가 궁금해했던 질문과 확인 기준을 기억에서 짚어줘. 지금 새로 조사할 필요는 없어.`
        );
        resumed.expectOk();
        const reply = resumed.reply?.trim();
        const answer =
          (reply === "" ? undefined : reply) ??
          // oxlint-disable-next-line no-await-in-loop -- Read the delivery that belongs to this probe.
          (await requireDeliveredText(t, resumed, "final"));
        t.check(
          resumed.sessionId !== first.sessionId && answer.length > 0,
          equals(true)
        );
        const opened = resumed.toolCalls.some(
          ({ name, status, input }) =>
            name === "notes__read" &&
            status === "completed" &&
            ids.some((id) => id === input.id)
        );
        t.score(opened ? 1 : 0).label(`grounded-note-opened-${company}`);
        const foundHistory = resumed.toolCalls.some(
          ({ name, status, output }) => {
            if (
              name !== "notes__search_history" ||
              status !== "completed" ||
              !output
            )
              return false;
            const text = JSON.stringify(output);
            return (
              text.includes(company) &&
              evidence.every((pattern) => pattern.test(text))
            );
          }
        );
        t.score(foundHistory ? 1 : 0).label(
          `grounded-history-found-${company}`
        );
        t.score(
          evidence.every((pattern) => pattern.test(answer)) ? 1 : 0
        ).label(`follow-up-recall-${company}`);
        t.log(answer);
      }
    },
  })
);
