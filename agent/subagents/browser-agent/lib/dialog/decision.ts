import { browserInputLifetimeMs } from "@shared/browser/live-view";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BrowserRetrieveResponse } from "@onkernel/sdk/resources/browsers";
import { kernel } from "../kernel";
import { browserDecisionSchema } from "../completion";

// Bind the offer to this exact document, visible dialog and button elements.
// The read and the final recheck + click each run in one page evaluation.
const inspectOrChoose = `
return await page.evaluate(({ id, selection, lifetime, requireKey }) => {
  const slot = Symbol.for("openinstinct.pending-browser-decision");
  const saved = document[slot];
  const visible = el => el.isConnected && el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
    el.getClientRects().length > 0 && !el.closest('[inert],[aria-hidden="true"]');
  const dialogs = [...document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],[popover]:popover-open')].filter(visible);
  if (selection === null) saved?.dispose();
  if (dialogs.length !== 1 || document.visibilityState !== "visible") return null;
  const dialog = dialogs[0];
  if (requireKey !== null && (!requireKey || document[Symbol.for("openinstinct.dialog-observer")]?.openings?.get(dialog)?.key !== requireKey)) return null;
  if (dialog.querySelector('input:not([type="hidden"]):not([type="button"]),textarea,select,iframe,[contenteditable="true"],[data-vault-secret],a[href]')) return null;
  const buttons = [...dialog.querySelectorAll('button,[role="button"],input[type="button"]')].filter(visible);
  const clean = text => (text || "").replace(/\\s+/g, " ").trim();
  const labels = buttons.map(b => clean(b.getAttribute("aria-label") || b.innerText || (b.tagName === "INPUT" ? b.value : "")));
  const labelIsValid = s => s.length > 0 && s.length <= 48 && !/^\\d+$/.test(s) && !["직접 선택 완료","작업 중단"].includes(s) && !/[\\r\\n\\u0000-\\u001f]/.test(s);
  if (buttons.length < 2 || buttons.length > 6 || !labels.every(labelIsValid) ||
      new Set(labels).size !== labels.length || buttons.some(b => b.matches(':disabled,[aria-disabled="true"]'))) return null;
  const walker = document.createTreeWalker(dialog, NodeFilter.SHOW_TEXT);
  const words = [];
  while(walker.nextNode()) {
    const el = walker.currentNode.parentElement;
    if (el && !el.closest('button,[role="button"],input,textarea,select,script,style,[data-vault-secret]') && visible(el))
      words.push(walker.currentNode.textContent);
  }
  const heading = clean(dialog.getAttribute("aria-label"));
  const body = clean(words.join(" "));
  const text = heading && !body.includes(heading) ? clean(heading + " " + body) : body;
  if (!text || text.length > 350) return null;
  const fingerprint = JSON.stringify([location.href,text,labels]);
  if(selection === null) {
    const entry = { id, dialog, buttons, fingerprint, expires: Date.now() + lifetime };
    document[slot] = entry;
    // A manual choice or subsequent opening invalidates the chat reply.
    const invalidate = () => {
      if (document[slot] === entry) delete document[slot];
      observer.disconnect();
      clearTimeout(timer);
      dialog.removeEventListener("click", invalidate, true);
    };
    const observer = new MutationObserver(records => {
      if(records.some(r => (r.type === "attributes" && (r.target === dialog || r.target.contains(dialog)) && ["open","hidden","inert","aria-hidden"].includes(r.attributeName)) ||
          (r.type === "childList" && [...r.removedNodes].some(n => n === dialog || n.contains(dialog))))) invalidate();
      if (!visible(dialog) || buttons.some(b => !visible(b))) invalidate();
      if (document[slot] !== entry) observer.disconnect();
    });
    observer.observe(document,{subtree:true,childList:true,attributes:true});
    dialog.addEventListener("click",invalidate,{once:true,capture:true});
    const timer = setTimeout(invalidate,lifetime);
    entry.dispose = invalidate;
    return {text,labels};
  }
  if (!saved || saved.id!==id || saved.expires<=Date.now() || saved.dialog!==dialog ||
      saved.fingerprint!==fingerprint || saved.buttons.some((b,i)=>b!==buttons[i])) return null;
  const i = labels.indexOf(selection);
  if (i < 0) return null;
  const target = buttons[i], box = target.getBoundingClientRect();
  const hit = document.elementFromPoint(box.x + box.width/2, box.y + box.height/2);
  if (!hit || !target.contains(hit)) return null;
  saved.dispose();
  target.click();
  return true;
}, {id: decisionId, selection: selectedLabel, lifetime: lifetimeMs, requireKey: requiredKey});`;

const snapshot = z.object({
  text: z.string().min(1).max(350),
  labels: browserDecisionSchema.shape.labels,
});

async function inspect(
  sessionId: string,
  id: string,
  selected: string | null,
  signal: AbortSignal,
  requiredKey: string | null = null
) {
  return kernel.browsers.playwright.execute(
    sessionId,
    {
      code: `const requiredKey=${JSON.stringify(requiredKey)}, decisionId=${JSON.stringify(id)}, selectedLabel=${JSON.stringify(selected)}, lifetimeMs=${String(browserInputLifetimeMs)};\n${inspectOrChoose}`,
      timeout_sec: 6,
    },
    { signal, maxRetries: 0 }
  );
}

export async function readBrowserDecision(
  browser: Pick<BrowserRetrieveResponse, "session_id" | "region" | "proxy">,
  signal: AbortSignal,
  fallback?: { blockedKey?: string }
) {
  const id = randomUUID();
  if (fallback && !fallback.blockedKey) return undefined;
  const response = await inspect(
    browser.session_id,
    id,
    null,
    signal,
    fallback?.blockedKey ?? null
  );
  const observed = snapshot.safeParse(
    response.success ? response.result : null
  );
  if (!observed.success) return undefined;
  const { text, labels } = observed.data;
  const connectionLocation =
    /(?:해외|국외|외국|다른 국가|다른 나라).{0,24}(?:접속|로그인)|(?:overseas|foreign|international|another country).{0,30}(?:access|sign.in|log.in)|(?:access|sign.in|log.in).{0,30}(?:abroad|another country)/iu.test(
      text
    );
  const newYork =
    connectionLocation &&
    browser.region === "us-east" &&
    browser.proxy?.mode === "default";
  const instruction = [
    newYork
      ? "제가 쓰는 컴퓨터는 미국 뉴욕에서 접속해요. 그래서 해외 접속 안내가 뜰 수 있어요."
      : "",
    `화면에 이렇게 안내돼 있어요.\n“${text}”`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return { instruction, decision: { id, labels } };
}

export async function applyBrowserDecision(
  sessionId: string,
  decision: z.infer<typeof browserDecisionSchema>,
  label: string,
  signal: AbortSignal
) {
  if (!decision.labels.includes(label)) return false;
  const response = await inspect(sessionId, decision.id, label, signal);
  if (!response.success)
    throw new Error("The browser did not confirm dispatch.");
  return response.result === true;
}
