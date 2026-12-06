import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import {
  interviewBriefingDraft,
  interviewDraft,
  interviewGreeting,
  interviewOpeningDraft,
  interviewReceipt,
  renderInterview,
  type InterviewParticipant,
} from "@agent/lib/management-interview/reply";
import { readInterviewSources } from "@agent/lib/management-interview/source-reads";

async function interviewSourceReads(
  ...args: Parameters<typeof readInterviewSources>
) {
  "use step";
  return readInterviewSources(...args);
}

const output = (text: string) => ({
  kind: "management-interview" as const,
  text,
});
const introductionDraft = interviewOpeningDraft.pick({
  participants: true,
  speakerId: true,
});
const companyName = z.string().trim().min(1).max(300);
const answerFailed =
  "공개 자료를 확인하는 중 문제가 생겼습니다. 질문을 한 번 더 보내 주세요.";
const briefFailed = "최근 공식 발표 내용을 지금 확인하기 어렵습니다.";

export default defineWorkflowTool({
  availableInSubagents: false,
  description:
    "Verify executive identities and public-source evidence for the main agent during a management interview. Continue the same task with taskId. Include the referent from the actual conversation when forwarding a short follow-up.",
  inputSchema: z.object({
    action: z.enum(["open", "briefing", "question", "close"]),
    text: z.string().trim().max(4_096),
  }),
  outputSchema: interviewReceipt,
  async serve(receive, ctx) {
    "use workflow";
    let company = "";
    let participants: InterviewParticipant[] = [];
    let speaker: string | null = null;
    let greeting: string | undefined;
    let openingMessage: string | undefined;
    let child: ReturnType<typeof ctx.agent> | undefined;
    /* oxlint-disable eslint/no-await-in-loop -- Finish each interview turn and update its roster before receiving the next call. */
    for (;;) {
      const { input, abortSignal, callId } = await receive();
      const caller = ctx.session.auth.current;
      if (
        ctx.channel.kind !== "channel:telegram" ||
        caller?.authenticator !== "telegram-pilot"
      )
        return output(
          "경영진 면접은 모티브의 텔레그램 개인 채팅에서 열 수 있습니다."
        );

      const requestedCompany = companyName.safeParse(
        caller.attributes.interviewCompany
      ).data;
      if (input.action === "close" && !requestedCompany) {
        return {
          ...output("면접을 마쳤습니다. 일반 모티브 대화로 돌아갑니다."),
          phase: "closed",
        };
      }
      const messageId = z
        .string()
        .safeParse(caller.attributes.telegramMessageId).data;
      const continuingOpening =
        requestedCompany === company &&
        Boolean(greeting) &&
        (input.action === "briefing" ||
          (messageId !== undefined && messageId === openingMessage));
      const introducing = Boolean(requestedCompany && !continuingOpening);
      if (requestedCompany && introducing) {
        company = requestedCompany;
        greeting = undefined;
        openingMessage = messageId;
        participants = [];
        speaker = null;
        child = undefined;
      }
      if (!company)
        return output("먼저 /interview에서 면접할 회사를 선택해 주세요.");
      const opening = Boolean(requestedCompany);
      child ??= ctx.agent("management-interview");
      try {
        if (introducing) {
          const identity = await child.send(
            JSON.stringify({
              company,
              phase: "introduction",
              referenceDate: new Date().toISOString().slice(0, 10),
            }),
            { outputSchema: introductionDraft, signal: abortSignal }
          );
          const result = await identity.result();
          abortSignal.throwIfAborted();
          if (result.status === "completed" && result.data) {
            const draft = result.data;
            const reads = await interviewSourceReads(
              ctx.session.id,
              callId,
              draft.participants.map((person) => person.source)
            );
            const verified = renderInterview(
              {
                ...draft,
                facts: [],
                gap: "",
                clarification: "",
              },
              reads,
              [],
              null,
              true
            );
            participants = verified.participants;
            speaker = verified.speaker;
          } else if (result.sessionEnded) {
            child = undefined;
          }
          abortSignal.throwIfAborted();
          greeting = interviewGreeting(
            company,
            participants.find((person) => person.id === speaker)
          );
          ctx.reply({ ...output(greeting), phase: "introduction" });
          continue;
        }
        const response = await child.send<
          | z.infer<typeof interviewBriefingDraft>
          | z.infer<typeof interviewDraft>
        >(
          JSON.stringify({
            company,
            phase: opening ? "opening" : "question",
            referenceDate: new Date().toISOString().slice(0, 10),
            question: opening ? "" : input.text,
            participants: participants.map(
              ({ id, role, name, title, remit }) => ({
                id,
                role,
                name,
                title,
                remit,
              })
            ),
            previousSpeakerId: speaker,
          }),
          {
            outputSchema: opening ? interviewBriefingDraft : interviewDraft,
            signal: abortSignal,
          }
        );
        const result = await response.result();
        if (abortSignal.aborted) continue;
        const draft =
          result.status === "completed" && result.data
            ? "participants" in result.data
              ? result.data
              : {
                  ...result.data,
                  participants: [],
                  speakerId: speaker,
                  gap: "",
                  clarification: "",
                }
            : undefined;
        if (!draft) {
          if (result.sessionEnded) child = undefined;
          ctx.reply({
            ...output(opening ? briefFailed : answerFailed),
            phase: "evidence",
            ...(opening && greeting && { greeting }),
            references: [],
          });
          continue;
        }
        const reads = await interviewSourceReads(
          ctx.session.id,
          callId,
          [...draft.participants, ...draft.facts].map(({ source }) => source),
          opening
        );
        abortSignal.throwIfAborted();
        let present = renderInterview(
          draft,
          reads,
          participants,
          speaker,
          opening
        );
        const contextTopics = new Set(
          reads.evidence.flatMap(({ topic }) =>
            topic === "driver" || topic === "priority" ? [topic] : []
          )
        );
        if (
          opening &&
          (present.factCount <
            Math.min(
              2,
              reads.evidence.filter(
                (item) => item.kind === "earnings" && item.topic === "result"
              ).length
            ) ||
            (present.briefingSentences < 3 &&
              reads.evidence.filter((item) => item.kind === "earnings")
                .length >= 3) ||
            present.contextCount < contextTopics.size ||
            present.tooManyFigures)
        ) {
          const evidence = reads.evidence.filter(
            (item) => item.kind === "earnings"
          );
          if (evidence.length) {
            const revision = await child.send(
              JSON.stringify({
                company,
                phase: "briefing-repair",
                evidence,
                previousBriefing: present.text,
                tooManyFigures: present.tooManyFigures,
                briefingSentences: present.briefingSentences,
              }),
              { outputSchema: interviewBriefingDraft, signal: abortSignal }
            );
            const revised = await revision.result();
            abortSignal.throwIfAborted();
            if (revised.status === "completed" && revised.data) {
              const polished = renderInterview(
                {
                  ...draft,
                  facts: revised.data.facts,
                },
                reads,
                participants,
                speaker,
                true
              );
              if (
                polished.contextCount > present.contextCount ||
                (polished.contextCount === present.contextCount &&
                  (polished.factCount > present.factCount ||
                    (present.briefingSentences < 3 &&
                      polished.briefingSentences >= 3 &&
                      polished.factCount >= present.factCount &&
                      !polished.tooManyFigures) ||
                    (present.tooManyFigures &&
                      !polished.tooManyFigures &&
                      polished.factCount >= Math.min(2, present.factCount))))
              )
                present = polished;
            }
          }
        }
        participants = present.participants;
        speaker = present.speaker;
        ctx.reply({
          ...output(present.text),
          phase: "evidence",
          ...(opening && greeting && { greeting }),
          references: present.references,
        });
      } catch (error) {
        if (!abortSignal.aborted) throw error;
      }
    }
    /* oxlint-enable eslint/no-await-in-loop */
  },
});
