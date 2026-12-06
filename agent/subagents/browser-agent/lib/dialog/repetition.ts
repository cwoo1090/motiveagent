import type { DialogReview } from "./review";
import { defineState } from "eve/context";
import { z } from "zod";
import { kernel } from "../kernel";

const choice = z.object({
  key: z.string(),
  trigger: z.string(),
  documentId: z.string(),
  revisited: z.boolean(),
  matchingReviews: z.array(z.int().nonnegative()),
});

interface DialogHistory {
  turn: string;
  seen: { key: string; trigger: string; documentId?: string }[];
  blocked?: string;
}

const history = defineState<Record<string, DialogHistory>>(
  "worker.browser-dialog.history",
  () => ({})
);

// Only opaque fingerprints leave the page. Ignore volatile element refs and
// form values; distinguish openings of the same modal from successive reads.
const observeChoices = `
const pages = page.context().pages();
let target = page;
if (targetTab) {
  target = undefined;
  for (const candidate of pages) {
    const session = await candidate.context().newCDPSession(candidate);
    try {
      const { targetInfo } = await session.send("Target.getTargetInfo");
      if (
        targetInfo.targetId === targetTab ||
        targetInfo.targetId.slice(0, 10).toUpperCase() === targetTab
      ) {
        target = candidate;
        break;
      }
    } finally {
      await session.detach();
    }
  }
}
if (!target) throw new Error("Browser tab is unavailable.");
const result = [];
for (const frame of target.frames()) {
  if (
    frame.parentFrame() &&
    !(await (await frame.frameElement()).isVisible())
  )
    continue;
  const observation = await frame.evaluate(
    ({ turn, tab, frameIndex, reviews }) => {
      const selector =
        'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [popover]:popover-open';
      const controls =
        'button, [role="button"], input[type="button"], input[type="submit"], a[href]';
      const visible = (el) =>
        el.isConnected &&
        el.checkVisibility({
          visibilityProperty: true,
          opacityProperty: true,
        }) &&
        el.getClientRects().length > 0 &&
        !el.closest('[inert],[aria-hidden="true"]');
      const digest = (text) => {
        let h = 2166136261;
        for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
        return (h >>> 0).toString(36);
      };
      const label = (el) =>
        el.getAttribute("aria-label") ||
        el.innerText ||
        el.getAttribute("value") ||
        "";
      const dialogText = (el) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const parts = [];
        while (walker.nextNode()) {
          const parent = walker.currentNode.parentElement;
          if (
            parent &&
            !parent.closest(
              "input,textarea,select,[contenteditable],[data-vault-secret],script,style,button,[role=button],a[href]"
            ) &&
            visible(parent)
          )
            parts.push(walker.currentNode.textContent);
        }
        return parts.join(" ");
      };
      const keyFor = (el) => {
        const buttons = Array.from(el.querySelectorAll(controls))
          .filter(visible)
          .map(label);
        if (!buttons.length) return "";
        return digest(
          [
            tab,
            frameIndex,
            location.origin,
            location.pathname,
            el.getAttribute("aria-label"),
            dialogText(el),
            ...buttons,
          ]
            .join("|")
            .replace(/\\s+/g, " ")
            .trim()
        );
      };
      const visibleDialogs = () => Array.from(document.querySelectorAll(selector)).filter(visible);
      const observe = (watcher, dialog, key) => {
        let opening = watcher.openings.get(dialog);
        if (!opening) {
          opening = { key, id: Math.random().toString(36).slice(2), trigger: watcher.trigger };
          watcher.openings.set(dialog, opening);
        }
        const prior = watcher.acted.get(key);
        const buttons = Array.from(dialog.querySelectorAll(controls)).filter(visible);
        const body = [
          dialog.getAttribute("aria-label"),
          ...Array.from((dialog.getAttribute("aria-labelledby") || "").split(" "), id => id && document.getElementById(id)?.textContent),
          dialogText(dialog),
          ...Array.from(dialog.querySelectorAll("input[placeholder],textarea[placeholder]"), el => el.placeholder)
        ].filter(Boolean).join(" ").trim();
        const purpose = (body || buttons.map(label).join(" ")).replace(/\\s+/g, " ");
        // A close control plus one acknowledgement is common on a tip.
        // Two distinct choices need an explanation beyond "dismiss help".
        const alternatives = new Set(buttons.map(el => label(el).trim().toLowerCase())
          .filter(text => !/^(?:닫기(?: 버튼)?|close(?: (?:dialog|button|window))?|dismiss|[×✕✖x])$/.test(text)));
        const matchingReviews = reviews.flatMap((item, index) =>
          purpose.includes(item.excerpt) &&
          (item.effect !== "dismiss_information" || alternatives.size <= 1) ? [index] : []
        );
        return {
          key, documentId: watcher.documentId, trigger: opening.trigger,
          revisited: Boolean(prior && prior.id !== opening.id &&
            (!prior.trigger || !opening.trigger || prior.trigger === opening.trigger)),
          matchingReviews
        };
      };
      const slot = Symbol.for("openinstinct.dialog-observer");
      let watcher = document[slot];
      if (watcher?.turn !== turn || !watcher.openings) {
        watcher?.dispose();
        watcher = {
          turn,
          trigger: "",
          documentId: Math.random().toString(36).slice(2),
          openings: new Map(),
          acted: new Map(),
        };
        const trackTrigger = (e) => {
          if (!(e.target instanceof Element)) return;
          const dialog = e.target.closest(selector);
          if (dialog && visible(dialog)) {
            const key = keyFor(dialog);
            if (key && e.target.closest(controls)) {
              observe(watcher, dialog, key);
              watcher.acted.set(key, watcher.openings.get(dialog));
            }
            return;
          }
          const control = e.target.closest(controls);
          watcher.trigger = control
            ? digest(
                [control.tagName, label(control) || control.id].join("|")
              )
            : "";
        };
        const checkClosed = () => {
          for (const [dialog, opening] of watcher.openings) {
            if (visible(dialog)) continue;
            watcher.openings.delete(dialog);
            const replacement = visibleDialogs().find(el => !watcher.openings.has(el) && keyFor(el) === opening.key);
            if (replacement) watcher.openings.set(replacement, opening);
          }
        };
        const observer = new MutationObserver(checkClosed);
        observer.observe(document, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: [
            "open",
            "hidden",
            "style",
            "class",
            "aria-hidden",
            "inert",
          ],
        });
        document.addEventListener("click", trackTrigger, true);
        watcher.dispose = () => {
          observer.disconnect();
          document.removeEventListener("click", trackTrigger, true);
        };
        document[slot] = watcher;
      }
      return visibleDialogs().flatMap(el => {
        const key = keyFor(el);
        return key ? [observe(watcher, el, key)] : [];
      });
    },
    {
      turn: turnId,
      reviews: dialogReviews,
      tab: pages.indexOf(target),
      frameIndex: target.frames().indexOf(frame),
    }
  );
  result.push(...observation);
}
return result;`;

export async function checkBrowserDialog(
  browserId: string,
  turn: string,
  signal?: AbortSignal,
  tab?: string,
  review?: DialogReview
) {
  const previous = history.get()[browserId];
  const message =
    "Browser interaction paused: the same choice dialog returned after the worker left it. Do not retry by another tool. Inspect its current text, explain the unresolved decision, and call manage_browsers request_input in direct mode for this session, then return the handoff with eve__reply.";
  const dialogReviews =
    review?.map(({ excerpt, effect }) => ({
      excerpt: excerpt.replace(/\s+/gu, " "),
      effect,
    })) ?? [];
  const observed = await kernel.browsers.playwright.execute(
    browserId,
    {
      code: `const turnId = ${JSON.stringify(turn)}; const targetTab = ${JSON.stringify(tab ?? "")}; const dialogReviews = ${JSON.stringify(dialogReviews)};\n${observeChoices}`,
      timeout_sec: 5,
    },
    { signal }
  );
  const current = z.array(choice).safeParse(observed.result);
  if (!observed.success || !current.success)
    throw new Error(
      "Could not inspect the page before acting. Read the current screen; if inspection remains unavailable, return the blocker for human takeover."
    );
  const seen = previous?.turn === turn ? [...previous.seen] : [];
  let blocked =
    previous?.blocked &&
    current.data.some((item) => item.key === previous.blocked)
      ? previous.blocked
      : undefined;
  for (const item of current.data) {
    const prior = seen.find(
      (c) =>
        c.key === item.key &&
        (!c.trigger || !item.trigger || c.trigger === item.trigger)
    );
    if (
      item.revisited ||
      (prior?.documentId && prior.documentId !== item.documentId)
    )
      blocked = item.key;
    if (item.matchingReviews.length && !prior)
      seen.push({
        key: item.key,
        trigger: item.trigger,
        documentId: item.documentId,
      });
  }
  history.update((state) => ({
    ...state,
    [browserId]: { turn, seen: seen.slice(-32), ...(blocked && { blocked }) },
  }));
  if (blocked) throw new Error(message);
  const matched = new Set(current.data.flatMap((item) => item.matchingReviews));
  if (
    dialogReviews.length &&
    matched.size !== dialogReviews.length &&
    current.data.every((item) => item.matchingReviews.length)
  )
    throw new Error(
      "The reviewed dialog is no longer on this screen. No action was dispatched. Read the current screen before choosing the next step."
    );
  if (current.data.some((item) => !item.matchingReviews.length))
    throw new Error(
      "Action was not dispatched. Inspect each visible dialog with browser_snapshot. For a new decision, leave every option untouched and call manage_browsers request_input (direct, user_decision). Even closing or deferring chooses an outcome. For purely informational help or a step already authorized, retry with dialog_review covering the current dialogs, then inspect the new state."
    );
}

export function blockedBrowserChoice(browserId: string, turn: string) {
  const entry = history.get()[browserId];
  return entry?.turn === turn ? entry.blocked : undefined;
}

export function forgetBrowserDialogs(browserId: string) {
  history.update((state) => {
    const { [browserId]: _removed, ...remaining } = state;
    return remaining;
  });
}
