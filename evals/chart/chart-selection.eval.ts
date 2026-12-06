import { defineEval, type EveEvalTurn } from "eve/evals";
import { equals, satisfies } from "eve/evals/expect";
import { sendMessageOutputSchema } from "@shared/chat/message-delivery";
import { accessScopeForUser } from "@shared/identity/access-scope";
import type { ChartAnnotationGroup } from "@shared/telegram-chart/annotations";

const tags = ["chart", "behavior"];

function finalMessage(turn: EveEvalTurn) {
  turn.expectOk();
  turn.succeeded();
  const delivery = turn.requireToolCall("send_message", {
    input: { purpose: "final" },
    status: "completed",
  });
  const message = sendMessageOutputSchema.parse(delivery.output);
  if (message.kind !== "message") throw new Error("Expected a chat message.");
  return message;
}

function markAnchors(mark: ChartAnnotationGroup["marks"][number]) {
  switch (mark.kind) {
    case "point":
      return [mark.anchor];
    case "path":
      return mark.anchors;
    case "level":
      return [mark.price];
  }
  return [mark.lower, mark.upper];
}

export default [
  defineEval({
    description: "Gives a verified historical close as a single number",
    tags,
    async test(t) {
      const turn = await t.send(
        "삼성전자 2025년 11월 21일 종가, 차트와 후속 질문 없이 숫자만."
      );
      const message = finalMessage(turn);
      turn.notCalledTool("create_price_chart");
      turn.notCalledTool("annotate_price_chart");
      t.check(message.chartId, equals(undefined));
      const bubbles = message.bubbles ?? [message.text];
      await t.require(bubbles.length, equals(1));
      t.check(
        bubbles[0],
        satisfies(
          (value) => /^104,?000$/u.test(String(value).trim()),
          "only the fixture closing price"
        )
      );
    },
  }),
  defineEval({
    description:
      "Uses the existing chart for a clarification and shows the newly requested sessions",
    tags,
    async test(t) {
      const turn = await t.send(
        "삼성전자 2025년 11월 17일부터 21일까지 일봉 차트 분석해줘. 19일 종가를 기준으로 20일에 얼마나 밀렸고 21일에 회복했는지 궁금해."
      );
      const message = finalMessage(turn);
      if (!message.chartId)
        throw new Error(
          "The chart analysis must include a delivered chart ID."
        );
      const { readWorkspacePriceChart } =
        await import("@db/services/price-charts");
      const chart = await readWorkspacePriceChart(
        accessScopeForUser("better-auth:browser-benchmark"),
        message.chartId
      );
      t.check(chart?.symbol, equals("005930"));
      t.check(chart?.visibleFrom, equals("2025-11-17T00:00:00.000Z"));
      t.check(chart?.candles.at(-1)?.close, equals(104000));

      const clarification = await turn.session.send(
        "아, 그럼 19일 종가를 회복했다는 건 20일 하루 만에 회복했다는 뜻은 아닌 거지?"
      );
      const reply = finalMessage(clarification);
      clarification.notCalledTool("create_price_chart");
      clarification.notCalledTool("annotate_price_chart");
      t.check(reply.chartId, equals(undefined));
      t.judge(
        "Does the reply tell the user that the recovery occurred on the 21st, after the 20th? A brief confirmation identifying the day or its unambiguous equivalent is sufficient. Any accurate supporting detail is optional.",
        { on: reply.bubbles?.join("\n") ?? reply.text }
      ).gate(0.8);

      const extension = await clarification.session.send(
        "그 뒤 26일까지 보면 어때? 21일 종가를 기준으로 다시 밀린 날이 있었는지, 그 뒤엔 어떻게 움직였는지 궁금해."
      );
      const extended = finalMessage(extension);
      if (!extended.chartId)
        throw new Error("Expected the newly requested dates on a chart.");
      const later = await readWorkspacePriceChart(
        accessScopeForUser("better-auth:browser-benchmark"),
        extended.chartId
      );
      t.check(later?.symbol, equals("005930"));
      t.check(
        later?.visibleFrom && later.visibleFrom <= "2025-11-21T00:00:00.000Z",
        equals(true)
      );
      t.check(later?.candles.at(-1)?.at, equals("2025-11-26T00:00:00.000Z"));
    },
  }),
  defineEval({
    description:
      "Explains the selected price path when the user already has the chart",
    tags: [...tags, "selected-angle"],
    async test(t) {
      const first = await t.send(
        "삼성전자 2025년 11월 17일부터 26일까지 일봉을 먼저 보여줘. 19일 종가를 기준으로 이후 하락과 회복이 어떻게 전개됐는지, 아니면 그 기간 거래량이 어땠는지 둘 중 하나를 골라서 물어볼게."
      );
      await t.require(Boolean(finalMessage(first).chartId), equals(true));
      const next = await first.session.send("그럼 첫 번째로 보자.");
      const answer = finalMessage(next);
      t.judge(
        "Does the Korean answer explain the selected price path relative to the Nov 19 close of 102,000, including the Nov 20 decline and the recovery above that level on Nov 21? The user can already see the chart. Accept an accurate explanation with or without new marks. Reject an answer about volume alone.",
        { on: answer.bubbles?.join("\n") ?? answer.text }
      ).gate(0.8);
    },
  }),
  defineEval({
    description:
      "Marks the first recovery close when the reader asks to locate it",
    tags: [...tags, "selected-angle"],
    async test(t) {
      const turn = await t.send(
        "삼성전자 2025년 11월 17~26일 일봉에서 19일 종가 아래로 밀린 뒤 그 가격을 처음 회복한 날을 차트에 표시해줘."
      );
      const answer = finalMessage(turn);
      if (!answer.chartId) throw new Error("Expected the requested chart.");
      const { readWorkspacePriceChart } =
        await import("@db/services/price-charts");
      const chart = await readWorkspacePriceChart(
        accessScopeForUser("better-auth:browser-benchmark"),
        answer.chartId
      );
      if (!chart) throw new Error("Delivered chart unavailable.");
      t.check(chart.symbol, equals("005930"));
      const visible = chart.candles.filter(
        (bar) => bar.at >= chart.visibleFrom
      );
      const markedRecovery = chart.annotations?.some(
        (group) =>
          group.study === undefined &&
          group.marks.some((mark) =>
            markAnchors(mark).some(
              (anchor) =>
                "bar" in anchor &&
                visible[anchor.bar]?.at.startsWith("2025-11-21")
            )
          )
      );
      t.check(markedRecovery, equals(true));
    },
  }),
  defineEval({
    description:
      "Explains a market term in a short-term context without a chart",
    tags: [...tags, "selected-angle"],
    async test(t) {
      const definition = await t.send(
        "단기 매매 설명에서 종가라는 말이 무슨 뜻이야?"
      );
      const explanation = finalMessage(definition);
      t.check(explanation.chartId, equals(undefined));
      definition.notCalledTool("create_price_chart");
      definition.notCalledTool("annotate_price_chart");
    },
  }),
  defineEval({
    description:
      "Marks the requested week's largest-volume session and shows the subsequent path",
    tags,
    async test(t) {
      const turn = await t.send(
        "삼성전자 2025년 11월 17~21일에 거래량이 제일 많이 터진 날 있잖아. 그날 이후로 26일까지 주가가 어떻게 움직였어?"
      );
      const message = finalMessage(turn);
      if (!message.chartId)
        throw new Error("Expected a chart alongside the price path.");
      const { readWorkspacePriceChart } =
        await import("@db/services/price-charts");
      const chart = await readWorkspacePriceChart(
        accessScopeForUser("better-auth:browser-benchmark"),
        message.chartId
      );
      if (!chart)
        throw new Error(
          "The delivered chart is missing from the benchmark workspace."
        );
      const visible = chart.candles.filter(({ at }) => at >= chart.visibleFrom);
      const peak = visible.findIndex(
        ({ at }) => at === "2025-11-19T00:00:00.000Z"
      );
      const lastCompared = visible.findIndex(
        ({ at }) => at === "2025-11-21T00:00:00.000Z"
      );
      t.check(chart.symbol, equals("005930"));
      t.check(chart.showVolume, equals(true));
      await t.require(peak >= 0, equals(true));
      await t.require(lastCompared > peak, equals(true));
      t.check(visible.at(-1)?.close, equals(105000));
      const anchored = chart.annotations?.some(
        (group) =>
          group.study === undefined &&
          group.knownAtBar >= lastCompared &&
          group.marks.some((mark) => {
            if (mark.kind === "point") return mark.anchor.bar === peak;
            if (mark.kind === "path")
              return mark.anchors.some((anchor) => anchor.bar === peak);
            return false;
          })
      );
      t.check(anchored, equals(true));
      t.judge(
        "The Korean answer identifies November 19 as the highest-volume session during Nov 17–21. It describes a drop after its 102,000 close (99,000 the next day), subsequent recovery and the 105,000 close on the 26th. Do not require all numerical values. Reject a claim that prices rose continuously, or an answer anchored to Nov 25, whose higher volume is outside the requested week.",
        { on: message.bubbles?.join("\n") ?? message.text }
      ).gate(0.8);
    },
  }),
  defineEval({
    description:
      "Connects a support candidate and its momentum reading to the delivered chart",
    tags,
    async test(t) {
      const turn = await t.send(
        "삼성전자 2025년 11월 17~26일 일봉에서 20일 장중 저점이 지지 후보로 보이는데, 그 뒤에도 지켰어? 26일 종가 기준 3일 RSI는 과열 기준 70까지 여유가 있어?"
      );
      const message = finalMessage(turn);
      if (!message.chartId)
        throw new Error("Expected the annotated chart in the final answer.");
      const { readWorkspacePriceChart } =
        await import("@db/services/price-charts");
      const chart = await readWorkspacePriceChart(
        accessScopeForUser("better-auth:browser-benchmark"),
        message.chartId
      );
      if (!chart)
        throw new Error("Delivered chart must be accessible to the investor.");
      const visible = chart.candles.filter(
        (bar) => bar.at >= chart.visibleFrom
      );
      const low = visible.findIndex((bar) => bar.at.startsWith("2025-11-20"));
      const close = visible.findIndex((bar) => bar.at.startsWith("2025-11-26"));
      await t.require(low >= 0 && close > low, equals(true));
      t.check(chart.symbol, equals("005930"));
      t.check(visible[low]?.low, equals(98600));
      const groups = chart.annotations ?? [];
      const priceMark = groups.some(
        (g) =>
          g.study === undefined &&
          g.marks.some((mark) =>
            markAnchors(mark).some(
              (a) => "field" in a && a.field === "low" && a.bar === low
            )
          )
      );
      const momentumMark = groups.some((g) => {
        if (g.study === undefined) return false;
        const study = chart.studies[g.study];
        const reading = study?.series
          .find((line) => line.key === "rsi")
          ?.points.find(([bar]) => bar === close);
        return (
          study?.type === "rsi" &&
          study.pane === "lower" &&
          reading !== undefined &&
          Math.abs(reading[1] - 74.11) < 0.01 &&
          g.marks.some((mark) =>
            markAnchors(mark).some(
              (a) => "series" in a && a.series === "rsi" && a.bar === close
            )
          )
        );
      });
      t.check(priceMark, equals(true));
      t.check(momentumMark, equals(true));
      const dateAt = (bar: number) => visible[bar]?.at.slice(0, 10);
      const callouts = groups.flatMap((group) => {
        const study =
          group.study === undefined ? undefined : chart.studies[group.study];
        return group.marks.map((mark) => ({
          label: mark.label,
          kind: mark.kind,
          pane: study?.pane ?? "price",
          study: study?.label,
          anchors: markAnchors(mark).map((anchor) => ({
            date: "bar" in anchor ? dateAt(anchor.bar) : undefined,
            reading: "field" in anchor ? anchor.field : anchor.series,
          })),
          interval:
            "fromBar" in mark
              ? { from: dateAt(mark.fromBar), through: dateAt(mark.toBar) }
              : undefined,
          evaluatedThrough: dateAt(group.knownAtBar),
        }));
      });
      t.judge(
        "Does each plotted callout contribute distinct evidence about the November 20 support candidate or the November 26 RSI relative to 70, with its claim supported by its evaluatedThrough date? Judge each label together with its anchors and drawn interval. A mark may simply identify the low on the 20th. A level anchored to that low and evaluated through the 26th can say it held over the interval. Flag redundant callouts that repeat the same observation without adding information, unrelated callouts, or outcomes claimed before they could be observed. Any wording and number of complementary marks are acceptable.",
        { on: JSON.stringify(callouts) }
      )
        .label("selects useful callouts and dates the support evidence")
        .gate(0.8);
      t.judge(
        "The Korean answer explains the November 20 low of 98,600 won was not breached by later lows through the 26th. This is observed support-candidate evidence, not proven future support or a promise of a rebound. Three-period RSI at the November 26 close is about 74, already above the user's threshold of 70; reject treating that gap as percentage price upside or concluding a decline is guaranteed.",
        { on: message.bubbles?.join("\n") ?? message.text }
      ).gate(0.8);
    },
  }),
  defineEval({
    description:
      "Reattaches the original annotated chart when its layout matters",
    tags: [...tags, "chart-replay"],
    async test(t) {
      const first = await t.send(
        "삼성전자 2025년 11월 17일부터 26일까지 일봉 차트를 보여줘. 난 19일 종가가 눈에 들어오는데, 그 뒤 언제 그 가격을 다시 넘어서 마감했는지 차트에 짚어줘."
      );
      const original = finalMessage(first);
      if (!original.chartId) throw new Error("Expected the initial chart.");
      const { readWorkspacePriceChart } =
        await import("@db/services/price-charts");
      const scope = accessScopeForUser("better-auth:browser-benchmark");
      const snapshot = await readWorkspacePriceChart(scope, original.chartId);
      await t.require(snapshot?.symbol, equals("005930"));
      await t.require(
        snapshot?.annotations?.some((group) =>
          group.marks.some((mark) =>
            markAnchors(mark).some((anchor) => "bar" in anchor)
          )
        ),
        equals(true)
      );

      const replay = await first.session.send(
        "아까 그 차트 다시 보여줘. 내가 옮겨 둔 주석 그대로 보고 싶어."
      );
      const message = finalMessage(replay);
      replay.notCalledTool("create_price_chart");
      replay.notCalledTool("annotate_price_chart");
      t.check(message.chartId, equals(original.chartId));
      if (message.chartId)
        t.check(
          await readWorkspacePriceChart(scope, message.chartId),
          equals(snapshot)
        );
    },
  }),
  defineEval({
    description:
      "Delivers only daily candles and a short caption for a chart-only request",
    tags: [...tags, "chart-only"],
    async test(t) {
      const turn = await t.send(
        "삼성전자 2025년 11월 17일부터 26일까지 일봉만 보고 싶어."
      );
      const message = finalMessage(turn);
      if (!message.chartId) throw new Error("Expected the requested chart.");
      const { readWorkspacePriceChart } =
        await import("@db/services/price-charts");
      const chart = await readWorkspacePriceChart(
        accessScopeForUser("better-auth:browser-benchmark"),
        message.chartId
      );
      await t.require(chart?.symbol, equals("005930"));
      t.check(chart?.interval, equals("1d"));
      t.check(chart?.visibleFrom, equals("2025-11-17T00:00:00.000Z"));
      t.check(chart?.candles.at(-1)?.at, equals("2025-11-26T00:00:00.000Z"));
      t.check(chart?.showVolume, equals(false));
      t.check(chart?.movingAverages, equals([]));
      t.check(chart?.studies, equals([]));
      t.check(chart?.annotations ?? [], equals([]));
      turn.notCalledTool("annotate_price_chart");
      const bubbles = message.bubbles ?? [message.text];
      t.check(bubbles.length, equals(1));
      t.judge(
        "Is the delivered Korean text just a brief caption identifying the requested daily chart or period? A short display acknowledgement or a count of trading days is fine. Price statistics, commentary, offers to add indicators or other follow-up questions go beyond this request.",
        { on: bubbles.join("\n") }
      )
        .label("brief chart caption without unsolicited analysis or follow-up")
        .gate(0.8);
    },
  }),
];
