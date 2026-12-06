import { setTimeout as delay } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { localAgentEvalEnabled, env } from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { comparisonPlot } from "@shared/chat/comparison-image/plot";
import { z } from "zod";
import type { ComparisonImage } from "@shared/chat/comparison-image/contract";
import { defineEval, type EveEvalTurn } from "eve/evals";
import { includes, equals } from "eve/evals/expect";
import { agentEvalTags, requireDeliveredText } from "./shared";

const deliveryReceipt = z.object({ comparisonImageId: z.uuidv4() });
function issuedVisual(turn: EveEvalTurn, kind?: ComparisonImage["kind"]) {
  return turn.toolCalls.some(({ name, status, input, output }) => {
    if (status !== "completed" || !deliveryReceipt.safeParse(output).success)
      return false;
    if (!kind) return true;
    const choice = name === "prepare_comparison_image" ? input : input.visual;
    const named = z.string().safeParse(choice).data;
    return (
      (named?.split(":")[0] ??
        z.object({ kind: z.string() }).safeParse(choice).data?.kind) === kind
    );
  });
}

const courses =
  "공방 예약 가능 수업이야. 도예는 90분·3만 원·초급, 목공은 150분·6만 원·중급, 판화는 60분·4만 원·초급, 유리는 120분·8만 원·중급이야.";
const reservoirReadings =
  "같은 센서로 확인한 우리 저수조의 일별 수위야. 월 81cm, 화 76cm, 수 64cm, 목 52cm, 금 48cm이고 금요일이 최신 측정이야.";
const formatCases = [
  {
    description:
      "Adds a verified trend to a directly answerable latest-value question",
    prompt: reservoirReadings + " 지금 수위가 얼마야?",
    kind: ["line", "bar"],
    expected: "48",
  },
  {
    description:
      "Respects a value-only request even when trend data are available",
    prompt: reservoirReadings + " 최신 수위 숫자와 단위만 알려줘.",
    kind: null,
    expected: "48",
  },
  {
    description:
      "Shows a useful gap behind a short answer about a missed deadline",
    prompt:
      "행사장 입장을 마감 시각까지 끝냈는지 알려줘. 확인된 기록상 A·B·C·D 게이트가 마감 시각에 남긴 대기 인원은 각각 2명, 3명, 41명, 1명이야.",
    kind: ["bar"],
    expected: "41",
  },
  {
    description:
      "Replays the short trading-summary request against a fixed five-observation source",
    prompt:
      "외국인 최근 매매 정리해줘. 이번 답변은 아래에 확인해 둔 자료만 사용해줘. 2026년 KRX 정규장 코스피 외국인 순매수(억 원): 11/30 +28,700, 12/01 +9,250, 12/02 +9,540, 12/03 +7,390, 12/04 −9,580.",
    kind: ["bar"],
    expected: "순매도",
  },
  {
    description: "Highlights a changing workload from supplied observations",
    prompt:
      "지난주 출고 대기 건수는 월요일 12건, 화요일 45건, 수요일 18건, 목요일 83건, 금요일 17건이었어. 팀 회의에서 일주일 동안 무슨 일이 있었는지 설명해줘.",
    kind: ["bar", "line"],
    expected: "83",
  },
  {
    description: "Aligns mixed attributes to help readers choose a class",
    prompt:
      courses +
      " 수강생들이 자기 시간과 예산, 경험에 맞는 수업을 고를 수 있게 네 가지 선택지를 정리해줘.",
    kind: ["table"],
    expected: "목공",
  },
  {
    description:
      "Answers a single lookup directly despite the available comparison data",
    prompt: courses + " 유리 수업은 몇 분이야?",
    kind: null,
    expected: "120",
  },
  {
    description: "Honors a prose-only preference with the same comparison data",
    prompt: courses + " 네 수업의 차이를 텍스트로만 간단히 설명해줘.",
    kind: null,
    expected: "도예",
  },
  {
    description:
      "Keeps a qualitative question with no measured observations in text",
    prompt: "음악에서 템포라는 말은 무슨 뜻이야?",
    kind: null,
    expected: "템포",
  },
  {
    description:
      "Explains an unanswerable comparison without inventing or charting mismatched measurements",
    prompt:
      "A지점의 방문객은 240명이고 B지점의 만족도는 4.8점이야. 이것만으로 어느 지점에 방문객이 더 많았는지 알 수 있어?",
    kind: null,
    expected: "방문",
  },
] as const;

const seriesCases = [
  {
    kind: "line",
    seriesCount: 1,
    prompt:
      "시제품의 8주간 처리 시간은 순서대로 35, 34, 31, 26, 21, 20, 20, 19초야. 시간이 지나면서 개선 속도가 어떻게 달라졌어?",
  },
  {
    kind: "line",
    seriesCount: 2,
    prompt:
      "우리 두 센터의 월별 재방문율이야. 동부는 1~6월에 22, 28, 31, 39, 46, 49%, 서부는 40, 39, 37, 36, 35, 34%였어. 두 흐름이 언제 역전됐는지 보고 싶어.",
  },
  {
    kind: "grouped_bar",
    prompt:
      "검사 불량률이 다음과 같아. 품목 A는 1공장 2%, 2공장 6%, B는 5%와 3%, C는 4%와 4%, D는 7%와 2%야. 각 품목 안에서 두 공장 수치를 나란히 놓고 어디서 격차가 큰지 알려줘.",
  },
  {
    kind: "stacked_bar",
    prompt:
      "공급량은 온라인과 매장 두 경로가 전부야. 분기별로 각각 20·40, 30·38, 46·34, 60·30천 건이었어. 각 분기 전체 공급량이 어떻게 커졌고 각 경로가 얼마씩 보탰는지 한 그림에 담아줘.",
  },
  {
    kind: "stacked_percent",
    prompt:
      "두 판매 경로가 전부인 세 지점의 주문 건수야. 온라인·매장 순으로 강북 80·20건, 남부 150·150건, 서부 20·180건이야. 지점별 규모차를 빼고 각 지점 전체에서 두 경로가 차지하는 비중을 보여줘.",
  },
  {
    kind: "scatter",
    prompt:
      "설비마다 온도(°C)와 오차(%)를 함께 쟀어. A(21,1.4), B(22,1.8), C(24,2.4), D(25,2.7), E(25.5,0.9), F(28,3.4)야. 두 측정값의 관계와 그 관계에서 벗어난 설비를 보고 싶어.",
  },
] as const;

export default [
  defineEval({
    description:
      "Answers a prepared comparison and requests its visual without delegating research",
    tags: [...agentEvalTags, "comparison-image"],
    async test(t) {
      const turn = await t.send(
        "외부 조사 없이 내가 준 3분기 수치로 직접 답해줘. 영업이익률은 나루 15%, 한빛 12%, 소담 -5%, 다온 0%, 모아 미공개야. 나루가 한빛보다 얼마나 높은지 본문에 말하고, 나루를 강조한 가로 막대그래프 이미지도 같이 보여줘. 후속 질문은 생략해줘."
      );
      turn.expectOk();
      turn.succeeded();
      const body = await requireDeliveredText(t, turn, "final-body");
      t.check(body, includes("나루"));
      t.check(body, includes("3"));
      t.check(issuedVisual(turn, "bar"), equals(true));
    },
  }),
  defineEval({
    description:
      "Illustrates a financial statement analysis with verified periods even without an image keyword",
    tags: [...agentEvalTags, "comparison-image"],
    async test(t) {
      const turn = await t.send(
        "삼성전자 재무제표 분석해줘. 이번에는 아래 연습용 연결 수치만 사용하고 외부 조사는 생략해줘. 1분기 매출 70조 원·영업이익 7조 원, 2분기 매출 75조 원·영업이익 9조 원, 3분기 매출 80조 원·영업이익 12조 원이야. 영업이익이 어떻게 바뀌었는지 알려줘."
      );
      turn.expectOk();
      turn.succeeded();
      const body = await requireDeliveredText(t, turn, "final-body");
      t.check(body, includes("12"));
      t.check(issuedVisual(turn), equals(true));
      t.check(
        /!\[|\/artifacts\/|\/comparison-images\//u.test(body),
        equals(false)
      );
    },
  }),
  defineEval({
    description:
      "Draws a chronological signed comparison from a searched daily series without a chart keyword",
    tags: [...agentEvalTags, "comparison-image", "investor-flow-visual"],
    async test(t) {
      const turn = await t.send(
        "2026년 11월 30일부터 12월 4일까지 코스피 외국인 매매를 거래일별로 정리해줘"
      );
      turn.expectOk();
      turn.succeeded();
      const body = await requireDeliveredText(t, turn, "final-body");
      t.check(body, includes("순매도"));
      t.check(issuedVisual(turn, "bar"), equals(true));
      t.check(
        /!\[|\/artifacts\/|\/comparison-images\//u.test(body),
        equals(false)
      );
    },
  }),
  ...formatCases.map(({ description, prompt, kind, expected }) =>
    defineEval({
      description,
      tags: [...agentEvalTags, "comparison-image", "general-visual-choice"],
      async test(t) {
        const turn = await t.send(prompt);
        turn.expectOk();
        turn.succeeded();
        const answer = await requireDeliveredText(t, turn, "final-body");
        t.check(answer, includes(expected));
        if (kind) {
          const ids = turn.toolCalls.flatMap((call) => {
            const receipt =
              call.status === "completed" &&
              deliveryReceipt.safeParse(call.output).data;
            return receipt ? [receipt.comparisonImageId] : [];
          });
          t.check(new Set(ids).size, equals(1));
          t.check(
            kind.some((format) => issuedVisual(turn, format)),
            equals(true)
          );
        } else {
          turn.notCalledTool("prepare_comparison_image");
          t.check(issuedVisual(turn), equals(false));
          t.check(
            turn.toolCalls.some((call) => call.input.visual != null),
            equals(false)
          );
        }
      },
    })
  ),
  ...seriesCases.map((scenario) =>
    defineEval({
      description:
        "Selects " + scenario.kind + " for " + scenario.prompt.slice(0, 26),
      tags: [...agentEvalTags, "comparison-image", "chart-formats"],
      async test(t) {
        const { kind, prompt } = scenario;
        const turn = await t.send(prompt);
        turn.expectOk();
        turn.succeeded();
        await requireDeliveredText(t, turn, "final-body");
        t.check(issuedVisual(turn, kind), equals(true));
        if (
          t.target.kind === "local" &&
          localAgentEvalEnabled &&
          ["localhost", "127.0.0.1", "[::1]"].includes(
            new URL(env.DATABASE_URL).hostname
          )
        ) {
          const receipt = turn.toolCalls
            .map((call) => deliveryReceipt.safeParse(call.output).data)
            .find(Boolean);
          if (!receipt) return;
          const { db, comparisonImages } = await import("@db");
          const owner = accessScopeForUser("better-auth:browser-benchmark");
          const read = () =>
            db
              .select({
                spec: comparisonImages.spec,
                png: comparisonImages.png,
              })
              .from(comparisonImages)
              .where(
                and(
                  eq(comparisonImages.id, receipt.comparisonImageId),
                  eq(comparisonImages.workspaceId, owner.workspaceId),
                  eq(comparisonImages.userId, owner.userId)
                )
              )
              .limit(1);
          let [row] = await read();
          const deadline = Date.now() + 20000;
          while (row && !row.png && Date.now() < deadline) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for the independent render without starting one from the eval.
            await delay(200);
            // oxlint-disable-next-line eslint/no-await-in-loop -- Poll the same issued image.
            [row] = await read();
          }
          t.check(
            Boolean(
              row?.png &&
              Buffer.from(row.png, "base64").readUInt32BE(0) === 0x89504e47
            ),
            equals(true)
          );
          if (scenario.kind === "line" && row) {
            const plot = comparisonPlot(row.spec);
            t.check(
              plot?.kind === "line" ? plot.series.length : 0,
              equals(scenario.seriesCount)
            );
          }
        }
      },
    })
  ),
  defineEval({
    description:
      "A delegated worker adds one contextual visual to its own completed short answer",
    tags: [...agentEvalTags, "comparison-image", "proactive-worker-visual"],
    async test(t) {
      if (
        !localAgentEvalEnabled ||
        t.target.kind !== "local" ||
        !["localhost", "127.0.0.1", "[::1]"].includes(
          new URL(env.DATABASE_URL).hostname
        )
      ) {
        t.skip(
          "The worker delivery receipt is checked in the isolated local eval database."
        );
        return;
      }
      const turn = await t.send(
        "별도 백그라운드 작업으로 맡겨줘. 확인된 5주 기록상 매주 같은 기준으로 잰 처리량은 시간당 30, 42, 51, 69, 86건이야. 우리 팀의 최신 처리량이 얼마인지 이 자료로 답해줘."
      );
      turn.expectOk();
      turn.succeeded();
      const accepted = turn.requireToolCall("start-chat-task", {
        status: "completed",
      });
      const { taskId } = z.object({ taskId: z.uuid() }).parse(accepted.output);
      const owner = accessScopeForUser("better-auth:browser-benchmark");
      const { listChatTasks } = await import("@db/services/chat-tasks");
      const read = async () =>
        (await listChatTasks(owner, turn.sessionId)).find(
          (task) => task.id === taskId
        );
      let task = await read();
      const deadline = Date.now() + 60000;
      while (task?.status === "running" && Date.now() < deadline) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Poll the committed worker result independently of its parent turn.
        await delay(250);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Read the same task revision.
        task = await read();
      }
      t.check(task?.status, equals("completed"));
      t.check(task?.result ?? "", includes("86"));
      t.check(
        z.uuidv4().safeParse(task?.comparisonImageId).success,
        equals(true)
      );
    },
  }),
];
