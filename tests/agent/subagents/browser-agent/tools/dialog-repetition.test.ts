import {
  readBrowserDecision,
  applyBrowserDecision,
} from "@agent/subagents/browser-agent/lib/dialog/decision";
import type { JsonValue } from "eve/events";
import { compileFunction } from "node:vm";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { checkBrowserDialog } from "@agent/subagents/browser-agent/lib/dialog/repetition";
import { executeBrowserLoopTool } from "@agent/subagents/browser-agent/lib/semantic-loop";
import { loop } from "@onkernel/browser-loop";
import computerAction from "@agent/subagents/browser-agent/tools/computer_action";
import { toolContextFor } from "@tests/helpers/tool-context";

const transport = vi.hoisted(() => ({
  execute:
    vi.fn<
      (
        id: string,
        input: { code: string }
      ) => Promise<{ success: boolean; result: JsonValue }>
    >(),
  batch: vi.fn<() => Promise<void>>(),
}));
vi.mock("@agent/subagents/browser-agent/lib/kernel", () => ({
  kernel: {
    browsers: {
      playwright: { execute: transport.execute },
      computer: { batch: transport.batch },
    },
  },
}));
vi.mock("@agent/subagents/browser-agent/lib/access", () => ({
  requireWorkerScope: async () => ({
    userId: "owner",
    workspaceId: "workspace",
  }),
}));
vi.mock("@agent/subagents/browser-agent/lib/owned-browser", () => ({
  requireOwnedBrowserSession: async () => ({ sessionId: "browser" }),
}));
vi.mock("eve/context", () => ({
  defineState<T>(_name: string, initial: () => T) {
    let value = initial();
    return {
      get: () => value,
      update: (fn: (current: T) => T) => {
        value = fn(value);
      },
    };
  },
}));

let browser: Browser | undefined;
let page: Page;

beforeAll(async () => {
  const serverless =
    process.platform === "linux"
      ? (await import("@sparticuz/chromium")).default
      : undefined;
  browser = await chromium.launch(
    serverless
      ? {
          executablePath: await serverless.executablePath(),
          args: serverless.args,
        }
      : { channel: "chrome" }
  );
  page = await browser.newPage();
  transport.execute.mockImplementation(async (_id, { code }) => {
    // Execute the worker-authored Kernel program against a local browser fixture.
    const run = compileFunction("return (async () => {" + code + "})();", [
      "page",
    ]);
    // The program passed by the real tool is an asynchronous function of this Playwright page.
    // oxlint-disable-next-line typescript/no-unsafe-call -- Node's compileFunction exposes Function without its argument signature.
    const result: unknown = await run(page);
    return { success: true, result: z.json().parse(result) };
  });
}, 30000);
afterAll(async () => {
  await browser?.close();
});

async function fixture() {
  await page.goto("about:blank");
  await page.setContent(`<button id="reserve">Reserve</button><button id="other">Other room</button>
    <dialog aria-label="Booking terms"><p>Additional fee applies</p><button>Later</button></dialog>
    <script>const d = document.querySelector("dialog"); for (const b of document.querySelectorAll("body > button")) b.onclick = () => d.showModal(); d.querySelector("button").onclick = () => d.close();</script>`);
}

const termsChoice = [
  {
    excerpt: "Additional fee applies",
    effect: "explicit_user_choice",
    basis: "The user specifically asked to defer this fee.",
  },
] as const;

it("blocks a reopened decision across semantic, Playwright, and coordinate calls, then resumes after a manual handoff", async () => {
  await fixture();
  const id = "guarded";
  const turn = toolContextFor().session.turn.id;
  await checkBrowserDialog(id, turn);
  await page.locator("#reserve").click();
  await expect(checkBrowserDialog(id, turn)).rejects.toThrow("user_decision");
  await checkBrowserDialog(id, turn, undefined, undefined, [...termsChoice]);
  await page.getByText("Later").click();
  await checkBrowserDialog(id, turn);
  await page.locator("#reserve").click();
  const click = () =>
    computerAction.execute(
      {
        session_id: id,
        actions: [{ type: "click_mouse", click_mouse: { x: 1, y: 1 } }],
      },
      toolContextFor()
    );
  await expect(click()).rejects.toThrow("request_input");
  expect(transport.batch).not.toHaveBeenCalled();
  for (const spec of [loop.tools.playwright(), loop.tools.browser.act()]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Replay attempts in order on the same browser.
    await expect(
      executeBrowserLoopTool(id, spec, {}, undefined, turn)
    ).rejects.toThrow("request_input");
  }
  await expect(checkBrowserDialog(id, "next-turn")).rejects.toThrow(
    "request_input"
  );
  await page.getByText("Later").click();
  await expect(checkBrowserDialog(id, "after-human")).resolves.toBeUndefined();
});

it("allows a dismissed notice and the same dialog opened for a different control", async () => {
  await fixture();
  const id = "ordinary";
  const check = () =>
    checkBrowserDialog(id, "task", undefined, undefined, [...termsChoice]);
  await checkBrowserDialog(id, "task");
  await page.locator("#reserve").click();
  await check();
  await page.getByText("Later").click();
  await checkBrowserDialog(id, "task");
  await page.locator("#other").click();
  await expect(check()).resolves.toBeUndefined();
  await page.locator("dialog").evaluate((element) => {
    element.replaceWith(element.cloneNode(true));
  });
  await expect(check()).resolves.toBeUndefined();
});

it("preserves a new access choice before its first click, including a proposed deferral", async () => {
  await page.goto("about:blank");
  await page.setContent(
    "<dialog open><p>Give collaborators access to private files?</p><button>Later</button><button>Allow</button></dialog>"
  );
  const ctx = toolContextFor();
  const run = (review?: Parameters<typeof checkBrowserDialog>[4]) =>
    computerAction.execute(
      {
        session_id: "first-access",
        actions: [{ type: "click_mouse", click_mouse: { x: 12, y: 12 } }],
        dialog_review: review,
      },
      ctx
    );

  await expect(run()).rejects.toThrow("user_decision");
  await expect(
    run([
      {
        effect: "dismiss_information",
        excerpt: "access to private files",
        basis: "Dismiss this with Later.",
      },
    ])
  ).rejects.toThrow("user_decision");
  expect(transport.batch).not.toHaveBeenCalled();
});

it("dismisses two independent tips one at a time and prevents a stale review from authorizing a new prompt", async () => {
  await page.goto("about:blank");
  await page.setContent(`
    <section role="dialog"><p>Drag columns to reorder them.</p><button aria-label="Close">×</button><button>OK</button></section>
    <section role="dialog"><p>Pin common searches here.</p><button>닫기</button><button>확인</button></section>
    <script>document.onclick = e => e.target.closest('button')?.parentElement.remove()</script>
  `);
  const tips = ["Drag columns", "Pin common searches"].map((excerpt) => ({
    excerpt,
    effect: "dismiss_information" as const,
    basis: "Only dismiss this feature explanation.",
  }));
  const turn = toolContextFor().session.turn.id;
  const check = (review: Parameters<typeof checkBrowserDialog>[4]) =>
    checkBrowserDialog("two-tips", turn, undefined, undefined, review);
  await expect(check(tips.slice(0, 1))).rejects.toThrow("dialog_review");
  await check(tips);
  await page.getByRole("button", { name: "OK", exact: true }).click();
  await check(tips.slice(1));
  await page.getByRole("button", { name: "확인" }).click();
  await check(undefined);
  await expect(check(tips)).rejects.toThrow("no longer on this screen");

  await page.setContent(
    "<dialog open><p>Publish this private document?</p><button>확인</button></dialog>"
  );
  await expect(check(tips)).rejects.toThrow("user_decision");
  await expect(
    check([
      {
        excerpt: "확인",
        effect: "dismiss_information",
        basis: "The button says OK.",
      },
    ])
  ).rejects.toThrow("dialog_review");
  await expect(page.getByRole("dialog").isVisible()).resolves.toBe(true);
});

it("permits a specifically chosen outcome and ordinary form input with the current dialog review", async () => {
  await page.goto("about:blank");
  await page.setContent(
    "<dialog open><p>Share the folder?</p><button>Share</button><button>Keep private</button></dialog>"
  );
  await expect(
    checkBrowserDialog("chosen", "task", undefined, undefined, [
      {
        excerpt: "Share the folder?",
        effect: "explicit_user_choice",
        basis: "The user explicitly chose Keep private for this folder.",
      },
    ])
  ).resolves.toBeUndefined();
  await page.setContent(
    '<dialog open><p>Find a city</p><input type="search"/><button>Search</button></dialog>'
  );
  await expect(
    checkBrowserDialog("chosen", "task", undefined, undefined, [
      {
        excerpt: "Find a city",
        effect: "assigned_step",
        basis: "Search the city named in the booking request.",
      },
    ])
  ).resolves.toBeUndefined();
});

const locationBrowser = {
  session_id: "test-browser",
  region: "us-east",
  proxy: { mode: "default" },
} as const;
const decisionSignal = new AbortController().signal;
async function showChoice() {
  await page.goto("about:blank");
  await page.setContent(
    `<dialog open><p>해외 접속을 허용할까요?</p><p>해외에서 거래하려면 설정 변경이 필요해요.</p><button>다음에</button><button>바꿀게요</button></dialog><script>document.onclick=e=>document.body.dataset.clicked=e.target.textContent;</script>`
  );
  const result = await readBrowserDecision(locationBrowser, decisionSignal);
  if (!result) throw Error("Expected a bound decision");
  return result;
}
it("offers the actual buttons neutrally and applies the selected one exactly once", async () => {
  const { instruction, decision } = await showChoice();
  expect(instruction).toContain("제가 쓰는 컴퓨터는 미국 뉴욕에서 접속해요");
  expect(instruction).toContain("해외에서 거래하려면 설정 변경이 필요해요.");
  expect(decision.labels).toEqual(["다음에", "바꿀게요"]);
  await expect(
    applyBrowserDecision(
      locationBrowser.session_id,
      decision,
      "바꿀게요",
      decisionSignal
    )
  ).resolves.toBe(true);
  expect(await page.locator("body").getAttribute("data-clicked")).toBe(
    "바꿀게요"
  );
  await expect(
    applyBrowserDecision(
      locationBrowser.session_id,
      decision,
      "다음에",
      decisionSignal
    )
  ).resolves.toBe(false);
});
it.each([
  "new terms",
  "replaced button",
  "manual",
  "new offer",
  "ambiguous",
  "navigation",
] as const)("refuses an old chat choice after %s", async (change) => {
  const { decision } = await showChoice();
  switch (change) {
    case "new terms":
      await page
        .locator("p")
        .last()
        .evaluate((p) => (p.textContent = "다른 설정"));
      break;
    case "replaced button":
      await page
        .locator("button")
        .last()
        .evaluate((b) => {
          b.replaceWith(b.cloneNode(true));
        });
      break;
    case "manual":
      await page.getByText("다음에").click();
      break;
    case "new offer":
      await readBrowserDecision(locationBrowser, decisionSignal);
      break;
    case "ambiguous":
      await page.locator("dialog").evaluate((el) => {
        document.body.append(el.cloneNode(true));
      });
      break;
    case "navigation":
      await page.goto("about:blank");
      break;
  }
  await expect(
    applyBrowserDecision(
      locationBrowser.session_id,
      decision,
      "바꿀게요",
      decisionSignal
    )
  ).resolves.toBe(false);
  expect(await page.locator("body").getAttribute("data-clicked")).not.toBe(
    "바꿀게요"
  );
});
it("keeps forms and duplicate labels in Live View and omits location for unrelated decisions", async () => {
  await showChoice();
  await page.locator("dialog p").evaluateAll((rows) => {
    for (const p of rows) p.textContent = "Share the folder?";
  });
  expect(
    (await readBrowserDecision(locationBrowser, decisionSignal))?.instruction
  ).not.toContain("뉴욕");
  await page.locator("dialog").evaluate((el) => {
    el.append(document.createElement("input"));
  });
  await expect(
    readBrowserDecision(locationBrowser, decisionSignal)
  ).resolves.toBeUndefined();
  await page.locator("input").evaluate((el) => {
    el.remove();
  });
  await page
    .locator("button")
    .last()
    .evaluate((el) => (el.textContent = "다음에"));
  await expect(
    readBrowserDecision(locationBrowser, decisionSignal)
  ).resolves.toBeUndefined();
});
