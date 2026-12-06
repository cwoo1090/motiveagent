import { expect, it, vi } from "vitest";
import type { PriceChartSnapshot } from "@shared/telegram-chart/contract";
import { studySelection } from "../web/telegram-chart-viewer/study-selection.js";

type LoadStudy = Parameters<typeof studySelection>[3];

const rsi: PriceChartSnapshot["studies"][number] = {
  type: "rsi",
  label: "RSI 7",
  parameters: { period: 7 },
  pane: "lower",
  series: [],
};

function control(checked: boolean, disabled = false) {
  return Object.assign(new EventTarget(), { checked, disabled });
}

it("toggles existing custom studies and restores only the selected SMA periods", async () => {
  const five = control(true);
  const twenty = control(false);
  const sixty = control(true);
  const custom = control(true);
  const load = vi.fn<LoadStudy>().mockResolvedValue(rsi);
  const selection = studySelection(
    [rsi],
    new Map([
      [5, five],
      [20, twenty],
      [60, sixty],
    ]),
    () => custom,
    load
  );
  expect(selection.getState("rsi")).toBe("on");
  await selection.setEnabled("rsi", false);
  await selection.setEnabled("rsi", true);
  expect(custom.checked).toBe(true);
  await selection.setEnabled("sma", false);
  expect([five.checked, twenty.checked, sixty.checked]).toEqual([
    false,
    false,
    false,
  ]);
  await selection.setEnabled("sma", true);
  expect([five.checked, twenty.checked, sixty.checked]).toEqual([
    true,
    false,
    true,
  ]);
  expect(load).not.toHaveBeenCalled();
});

it("retries transport failures, coalesces repeated adds and reuses the drawn study", async () => {
  const load = vi
    .fn<LoadStudy>()
    .mockResolvedValue(rsi)
    .mockRejectedValueOnce(new Error("offline"));
  const add = vi.fn<Parameters<typeof studySelection>[2]>(() => control(false));
  const selection = studySelection([], new Map(), add, load);
  await expect(selection.setEnabled("rsi", true)).rejects.toThrow("offline");
  expect(selection.getState("rsi")).toBe("off");
  await Promise.all([
    selection.setEnabled("rsi", true),
    selection.setEnabled("rsi", true),
  ]);
  expect(selection.getState("rsi")).toBe("on");
  await selection.setEnabled("rsi", false);
  await selection.setEnabled("rsi", true);
  expect(load).toHaveBeenCalledTimes(2);
  expect(add).toHaveBeenCalledTimes(1);
});

it("remembers an empty result for a chart and distinguishes it from a transport error", async () => {
  const load = vi.fn<LoadStudy>().mockResolvedValue(rsi);
  const selection = studySelection(
    [],
    new Map(),
    () => control(false, true),
    load
  );
  await selection.setEnabled("rsi", true);
  expect(selection.getState("rsi")).toBe("unavailable");
  await selection.setEnabled("rsi", true);
  expect(load).toHaveBeenCalledTimes(1);
});

it("enables an initially empty picker study when older data supplies readings", async () => {
  const saved = control(false, true);
  const load = vi.fn<LoadStudy>().mockResolvedValue(rsi);
  const selection = studySelection([], new Map(), () => saved, load);
  await selection.setEnabled("rsi", true);
  expect(selection.getState("rsi")).toBe("unavailable");
  saved.disabled = false;
  expect(selection.getState("rsi")).toBe("off");
  await selection.setEnabled("rsi", true);
  expect(selection.getState("rsi")).toBe("on");
  expect(load).toHaveBeenCalledOnce();
});
