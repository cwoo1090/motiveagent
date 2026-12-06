import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { z } from "zod";
import type { backtestJob } from "./data";
import { backtestResult } from "@shared/backtest/result";
import { backtestEngine } from "./engine";

const price = (date: string, open: number, close = open) => ({
  date,
  open,
  close,
  high: Math.max(open, close),
  low: Math.min(open, close),
  volume: 1000,
});
const history = [
  price("2026-01-02", 100, 101),
  price("2026-01-05", 120, 121),
  price("2026-01-06", 130),
  price("2026-01-07", 90),
  price("2026-01-08", 140),
];
const available = spawnSync("python3", ["-V"]).status === 0;

function run(code: string, job: Partial<z.output<typeof backtestJob>> = {}) {
  const process = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      [
        "import json, sys",
        "def load_rows(): return json.load(sys.stdin)",
        "def emit(value): print(json.dumps(value, allow_nan=False))",
        backtestEngine,
      ].join("\n"),
    ],
    {
      encoding: "utf8",
      timeout: 5000,
      input: JSON.stringify({
        code,
        symbols: ["TEST"],
        history: { TEST: history },
        parameters: { rise: 0.005 },
        from: "2026-01-02",
        through: "2026-01-08",
        feeBps: 100,
        events: [],
        ...job,
      }),
    }
  );
  expect(process.stderr).toBe("");
  expect(process.status).toBe(0);
  return z.json().parse(JSON.parse(process.stdout));
}

it.skipIf(!available)(
  "executes a new user rule at the following open with cost and holding-period accounting",
  () => {
    const output = backtestResult.parse(
      run(`
def decide(context):
    bar = context["history"]["TEST"][-1]
    position = context["positions"]["TEST"]
    if position["quantity"] == 0 and bar["close"] / bar["open"] - 1 > context["parameters"]["rise"]:
        return {"targets": {"TEST": 1}, "reason": "Intraday rise"}
    if position["quantity"] and context["session"] - position["entry_session"] >= 1:
        return {"targets": {"TEST": 0}, "reason": "Holding period"}
    return {"targets": {}}
`)
    );
    expect(
      output.trades.map(({ signalDate, date, side, price: fill }) => ({
        signalDate,
        date,
        side,
        fill,
      }))
    ).toEqual([
      { signalDate: "2026-01-02", date: "2026-01-05", side: "buy", fill: 120 },
      { signalDate: "2026-01-06", date: "2026-01-07", side: "sell", fill: 90 },
    ]);
    expect(output.curve.at(-1)?.equity).toBeCloseTo(
      (100 / 1.01 / 120) * 90 * 0.99
    );
  }
);

it.skipIf(!available)(
  "admits a dated event only once available and preserves earlier trades if later observations change",
  () => {
    const code = `
def decide(context):
    fresh = [item for item in context["events"] if item["visibleDate"] == context["date"]]
    if any(item["row"]["netBuy"] > 10 for item in fresh):
        return {"targets": {"TEST": 1}, "reason": "Confirmed flow"}
    return {"targets": {}}
`;
    const events = [
      {
        dataset: "flow",
        visibleDate: "2026-01-06",
        row: { date: "2026-01-02", netBuy: 25 },
      },
    ];
    const result = backtestResult.parse(run(code, { events }));
    const edited = backtestResult.parse(
      run(code, {
        events,
        history: { TEST: [...history.slice(0, 4), price("2026-01-08", 1)] },
      })
    );
    expect(result.trades).toMatchObject([
      { signalDate: "2026-01-06", date: "2026-01-07", side: "buy" },
    ]);
    expect(edited.trades).toEqual(result.trades);
    expect(edited.curve.slice(0, -1)).toEqual(result.curve.slice(0, -1));
  }
);

it.skipIf(!available)(
  "rejects strategies that try to read the entire observation file",
  () => {
    const rejected = z
      .object({ status: z.literal("error"), message: z.string() })
      .parse(
        run(`
def decide(context):
    open("backtest.json")
    return {"targets": {}}
`)
      );
    expect(rejected.message).toContain("NameError");
  }
);
