import { blockedBrowserChoice } from "../lib/dialog/repetition";
import { readBrowserDecision } from "../lib/dialog/decision";
import { appApprovalInstruction } from "@agent/lib/browser-app-approval";
import { liveBrowserHandoff } from "../lib/live-handoff";
import { credentialDeliveryBrowserTags } from "../lib/credential-delivery";
import { createHash } from "node:crypto";
import { ConflictError, NotFoundError } from "@onkernel/sdk";
import type {
  BrowserCreateParams,
  BrowserCreateResponse,
  BrowserRetrieveResponse,
  BrowserUpdateResponse,
} from "@onkernel/sdk/resources/browsers";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import {
  createBrowserSession,
  deleteBrowserSession,
  listBrowserSessions,
  listWorkerBrowserSessions,
  withBrowserProfileWriteLock,
} from "@db/services/browsers";
import { recordBrowserTraceDomains } from "@db/services/browser-traces";
import { validateWorkerCredentialRequest } from "@db/services/vault";
import { credentialDeliveryRefSchema } from "@shared/vault/schema";
import { kernel } from "@agent/subagents/browser-agent/lib/kernel";
import {
  isPublicResearchWorker,
  publicBrowserUrl,
  requireWorkerScope,
} from "@agent/subagents/browser-agent/lib/access";
import { disposeBrowserLoopSession } from "../lib/semantic-loop";
import type { browserInputRequestSchema } from "../lib/completion";
import { requireOwnedBrowserSession } from "@agent/subagents/browser-agent/lib/owned-browser";
import {
  domainFromUrl,
  harvestBrowserTraceDomains,
} from "@agent/subagents/browser-agent/lib/trace/domains";

const browserTimeoutFloorSeconds = 15 * 60;

// These strings are displayed to the user. Validate them before creating the signed handoff.
const koreanText = z
  .string()
  .trim()
  .regex(/[가-힣]/u, "Write the user-facing text in Korean.");
const ordinaryInputGuide = koreanText
  .max(500)
  .regex(
    /채팅|메[시세]지|답장|대화방/u,
    "Offer a chat reply in your own words."
  )
  .regex(
    /브라우저|라이브 뷰|라이브뷰/u,
    "Also offer direct entry in the browser."
  )
  .includes("입력 완료", {
    message:
      "Explain in your own words that the user can reply 입력 완료 after manual entry.",
  });
const inputStep = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("takeover"),
    instruction: koreanText
      .max(500)
      .describe(
        "Write a short Korean caption for the current screen. Separate the situation from what to do with a blank line. If the user needs to check multiple things, list each as a separate • line. Keep single button cues in prose. End by telling the user to press 조작 완료 in this chat. When only approval in a separate app is pending, use direct external_authentication."
      ),
  }),
  z.strictObject({
    mode: z.literal("details"),
    instruction: ordinaryInputGuide.describe(
      "Write the complete Korean caption in your own words. Briefly name the site and task without mentioning internal checks, then invite the user to reply in chat or enter the information in the browser. For Telegram, they return to chat and reply ‘입력 완료’ after manual entry. Refer to the fields collectively as 아래 정보. The workflow lists them below. Separate the context and how to respond with a blank line."
    ),
    fields: z
      .array(koreanText.max(55))
      .min(1)
      .max(8)
      .describe(
        "Names and formats of the ordinary fields needed now, in Korean, without their values."
      ),
  }),
  z.strictObject({
    mode: z.literal("direct"),
    action: z.enum([
      "secret_entry",
      "external_authentication",
      "user_decision",
      "browser_interaction",
    ]),
    instruction: koreanText
      .max(500)
      .describe(
        "Explain the specific action in Korean. For external_authentication, name the other app and the approval needed there, and end there. The channel adds the completion directions. Use this action only after the external approval is actually pending. For a decision, state what would change."
      ),
  }),
]);

const inputSchema = z.object({
  action: z.enum([
    "create",
    "update",
    "list",
    "get",
    "delete",
    "request_input",
  ]),
  browser_input: inputStep.optional(),
  credential_delivery_request_id: credentialDeliveryRefSchema.shape.requestId
    .optional()
    .describe(
      "For create during credential issuance, use the coordinator's private delivery request ID. This disables provider page telemetry and automatic handoff previews."
    ),

  save_changes: z.boolean().optional(),
  session_id: z.string().optional(),
  start_url: z.url().optional(),
  timeout_seconds: z
    .number()
    .int()
    .min(browserTimeoutFloorSeconds)
    .max(259_200)
    .optional(),
  viewport_width: z.number().int().min(1).optional(),
  viewport_height: z.number().int().min(1).optional(),
  status: z.enum(["active", "deleted", "all"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
});

const manageBrowsers = defineTool({
  description:
    'Manage browser sessions backed by the workspace persistent profile. Create read-only browsers by default so tasks can run in parallel. For vault login, create a browser with save_changes: true and delete it after authentication to save the profile. Use "request_input" with session_id and browser_input when a user must fill observed fields or operate the browser. Use takeover when the user wants control or an unresolved page blocker needs their intervention. Classify the current visible step. Use details for ordinary fields. Write the Korean handoff as a natural message about the actual task. The user sees your instruction verbatim above the field list. Use direct for passwords, codes, private input, or a step that requires interacting with the page. For details, list the missing ordinary fields in Korean in browser_input.fields. For direct, specify the concrete action and its Korean instruction. A login or connection request with ordinary fields uses details, which also offers direct browser entry. Never include personal values or URLs. Return the resulting handoff exactly with eve__reply and leave the browser running. Use "list" or "get" to inspect sessions.',
  inputSchema,
  async execute(input, context) {
    const scope = await requireWorkerScope(context, {
      allowPublicResearch: true,
    });
    const publicResearch = isPublicResearchWorker(context);
    const workerSessionId = publicResearch ? context.session.id : undefined;
    const signal = context.abortSignal;
    const interactive = resolveModeValue(context, { interactive: true });

    async function inputCompletion(
      browser: KernelBrowser,
      request: z.infer<typeof browserInputRequestSchema>
    ) {
      const root = context.session.parent?.rootSessionId;
      if (!root)
        throw new Error("Browser handoff requires a delegated worker.");
      const actor =
        context.session.auth.current ?? context.session.auth.initiator;
      return liveBrowserHandoff(
        root,
        browser,
        request,
        actor?.attributes.conversationChannel === "telegram",
        signal
      );
    }

    switch (input.action) {
      case "create": {
        if (input.credential_delivery_request_id) {
          if (!interactive || input.save_changes)
            throw new Error(
              "Use an interactive read-only browser for private credential delivery."
            );
          await validateWorkerCredentialRequest(
            scope,
            input.credential_delivery_request_id
          );
        }
        if (publicResearch && input.save_changes) {
          throw new Error("Research browsers use a temporary profile.");
        }
        const startUrl = publicResearch
          ? publicBrowserUrl.parse(input.start_url)
          : input.start_url;
        const create = async () => {
          const profile = publicResearch
            ? undefined
            : await ensureWorkspaceProfile(scope.workspaceId, signal);
          if (profile && input.save_changes) {
            const activeWriter = await findActiveProfileWriter(
              profile.id,
              signal
            );
            if (activeWriter) {
              throw new Error(
                `Browser session ${activeWriter.session_id} is already saving login state for this workspace. Retry after it finishes.`
              );
            }
          }
          const options: BrowserCreateParams = {
            start_url: startUrl,
            stealth: !publicResearch,
            ...(input.credential_delivery_request_id
              ? {
                  tags: credentialDeliveryBrowserTags(
                    input.credential_delivery_request_id
                  ),
                  telemetry: { enabled: false },
                }
              : {
                  telemetry: {
                    browser: { page: { enabled: true } },
                    enabled: true,
                  },
                }),
            timeout_seconds:
              input.timeout_seconds ?? browserTimeoutFloorSeconds,
            viewport: browserViewport(input),
          };
          if (interactive) options.headless = false;
          if (profile) {
            options.profile = {
              id: profile.id,
              save_changes: input.save_changes ?? false,
            };
          }
          const browser = await kernel.browsers.create(options, {
            maxRetries: 8,
            signal,
          });
          try {
            await createBrowserSession(scope, {
              createdAt: browser.created_at,
              sessionId: browser.session_id,
              workerSessionId: context.session.id,
            });
          } catch (error) {
            await kernel.browsers
              .deleteByID(browser.session_id, {
                signal: AbortSignal.timeout(5_000),
              })
              .catch(() => undefined);
            throw error;
          }
          const startDomain = startUrl ? domainFromUrl(startUrl) : undefined;
          if (startDomain) {
            await recordBrowserTraceDomains(scope, context.session.id, [
              startDomain,
            ]).catch(() => undefined);
          }
          return lifecycleResult(browser, publicResearch);
        };
        return input.save_changes
          ? withBrowserProfileWriteLock(scope, create)
          : create();
      }
      case "request_input": {
        if (!interactive || !input.browser_input)
          throw new Error(
            "Browser input handoffs require an interactive chat and input instructions."
          );
        const sessionId = requireSessionId(input.session_id);
        await requireOwnedBrowserSession(scope, sessionId, context.session.id);
        const browser = await retrieveBrowser(scope, sessionId, signal);
        const step = input.browser_input;
        if (
          step.mode === "direct" &&
          (step.action === "browser_interaction" ||
            step.action === "secret_entry")
        ) {
          const ordinary = await ordinaryFormFields(sessionId, signal);
          if (ordinary.length) {
            throw new Error(
              `The current screen needs ordinary form fields: ${JSON.stringify(ordinary)}. Keep this browser open and call request_input again in details mode with these fields and your own Korean caption offering chat or browser entry.`
            );
          }
        }
        if (
          step.mode === "takeover" ||
          (step.mode === "direct" &&
            (step.action === "user_decision" ||
              step.action === "browser_interaction"))
        ) {
          const declared =
            step.mode === "direct" && step.action === "user_decision";
          const decision = await readBrowserDecision(
            browser,
            signal,
            declared
              ? undefined
              : {
                  blockedKey: blockedBrowserChoice(
                    sessionId,
                    context.session.turn.id
                  ),
                }
          ).catch(() => undefined);
          signal.throwIfAborted();
          if (decision)
            return inputCompletion(browser, {
              mode: "decision",
              ...decision,
              fields: [],
            });
          if (step.mode === "direct" && step.action === "user_decision") {
            return inputCompletion(browser, {
              mode: "takeover",
              instruction:
                "사이트에서 선택을 요청하고 있어요. ‘브라우저 열기’를 눌러 내용을 확인하고 원하시는 쪽을 직접 선택해 주세요. 선택 후 이 채팅에서 ‘조작 완료’를 눌러 주세요.",
              fields: [],
            });
          }
        }
        if (step.mode === "takeover")
          return inputCompletion(browser, { ...step, fields: [] });
        if (step.mode === "details") {
          const caller =
            context.session.auth.current ?? context.session.auth.initiator;
          if (caller?.attributes.conversationChannel === "telegram") {
            const completionCue =
              step.instruction
                .split(/[.!?！？。\n]+/u)
                .findLast((sentence) => sentence.includes("입력 완료")) ?? "";
            if (!/답장|채팅|메[시세]지|대화방/u.test(completionCue)) {
              throw new Error(
                "After manual entry the user returns to Telegram and replies 입력 완료 in chat. Explain this in your own words; there is no completion button in the browser. Retry request_input with the same fields."
              );
            }
          }
          return inputCompletion(browser, step);
        }
        return inputCompletion(browser, {
          mode:
            step.action === "external_authentication" ? step.action : "direct",
          instruction:
            step.action === "external_authentication"
              ? appApprovalInstruction(step.instruction)
              : step.instruction,
          fields: [],
        });
      }
      case "list": {
        const records = workerSessionId
          ? await listWorkerBrowserSessions(scope, workerSessionId)
          : await listBrowserSessions(scope);
        const includeDeleted = input.status !== "active";
        const browsers = await Promise.all(
          records.map(async ({ sessionId }) => {
            try {
              const browser = await kernel.browsers.retrieve(
                sessionId,
                { include_deleted: includeDeleted },
                { signal }
              );
              const value = browserDescriptor(browser);
              if (input.status === "deleted" && value.status !== "deleted") {
                return null;
              }
              if (input.status === "active" && value.status !== "active") {
                return null;
              }
              return value;
            } catch (error) {
              if (isNotFoundError(error)) {
                await deleteBrowserSession(scope, sessionId);
              }
              return null;
            }
          })
        );
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 100;
        return {
          has_more: false,
          items: browsers
            .filter((browser) => browser !== null)
            .slice(offset, offset + limit),
          next_offset: null,
        };
      }
      case "get": {
        const sessionId = requireSessionId(input.session_id);
        await requireOwnedBrowserSession(scope, sessionId, workerSessionId);
        return browserDescriptor(
          await retrieveBrowser(scope, sessionId, signal)
        );
      }
      case "update": {
        const sessionId = requireSessionId(input.session_id);
        await requireOwnedBrowserSession(scope, sessionId, workerSessionId);
        const viewport = browserViewport(input);
        const browser = viewport
          ? await kernel.browsers.update(sessionId, { viewport }, { signal })
          : await retrieveBrowser(scope, sessionId, signal);
        return lifecycleResult(browser, publicResearch);
      }
      case "delete": {
        const sessionId = requireSessionId(input.session_id);
        const record = await requireOwnedBrowserSession(
          scope,
          sessionId,
          workerSessionId
        );
        await harvestBrowserTraceDomains(
          scope,
          record.workerSessionId ?? context.session.id,
          { createdAt: record.createdAt, sessionId: record.sessionId },
          signal
        );
        await disposeBrowserLoopSession(sessionId);
        await kernel.browsers
          .deleteByID(sessionId, { signal })
          .catch((cause: unknown) => {
            if (!isNotFoundError(cause)) throw cause;
          });
        await deleteBrowserSession(scope, sessionId);
        return "Browser session deleted successfully";
      }
    }
    throw new Error("Unsupported browser management action.");
  },
});

export default manageBrowsers;

// Confirm an ambiguous manual handoff using only field metadata. An unknown or
// sensitive field keeps the original direct-only handoff.
async function ordinaryFormFields(sessionId: string, signal: AbortSignal) {
  const observed = await kernel.browsers.playwright
    .execute(
      sessionId,
      {
        code: `return await page.evaluate(() => {
      const visible = el => el.checkVisibility({visibilityProperty:true,opacityProperty:true}) && el.getClientRects().length > 0;
      const modal = [...document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]')].filter(visible).at(-1);
      const scope = modal || document;
      if ([...scope.querySelectorAll('iframe,[contenteditable="true"],textarea')].some(visible)) return [];
      const names = new Set();
      for (const el of scope.querySelectorAll('input')) {
        if (!visible(el) || el.disabled || el.readOnly || ['hidden','button','submit','checkbox','radio','reset','image'].includes(el.type)) continue;
        const label = [el.autocomplete, el.name, el.placeholder, el.getAttribute('aria-label'), ...Array.from(el.labels || [], l=>l.textContent)].join(' ').toLowerCase();
        if (/password|one-time|otp|passcode|verification|pin\\b|code|card|주민등록|비밀번호|카드|인증\\s*(번호|코드)|보안\\s*(코드|번호)/.test(label) || el.type === 'password') return [];
        const field = /생년월일|birth|bday/.test(label) ? '생년월일'
          : /휴대폰|휴대전화|전화번호|mobile|phone/.test(label) || el.autocomplete === 'tel' ? '휴대폰 번호'
          : /이메일|e-?mail/.test(label) || el.type === 'email' ? '이메일'
          : /이름|성명|given-name|family-name|full.?name/.test(label) || el.autocomplete === 'name' ? '이름' : '';
        if (!field) return [];
        if (!el.value.length) names.add(field === '생년월일' && el.maxLength === 6 ? '생년월일(6자리)' : field);
      }
      return [...names];
    });`,
        timeout_sec: 4,
      },
      { signal }
    )
    .catch(() => undefined);
  return observed?.success
    ? (z
        .array(
          z.enum([
            "이름",
            "생년월일",
            "생년월일(6자리)",
            "휴대폰 번호",
            "이메일",
          ])
        )
        .safeParse(observed.result).data ?? [])
    : [];
}

function requireSessionId(sessionId: string | undefined) {
  if (!sessionId) throw new Error("A browser session ID is required.");
  return sessionId;
}

async function retrieveBrowser(
  scope: Awaited<ReturnType<typeof requireWorkerScope>>,
  sessionId: string,
  signal?: AbortSignal
) {
  try {
    return await kernel.browsers.retrieve(sessionId, {}, { signal });
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
    await disposeBrowserLoopSession(sessionId);
    await deleteBrowserSession(scope, sessionId);
    throw new Error(
      "Browser session no longer exists. Its stale record was removed; create a fresh browser instead of retrying this session ID.",
      { cause: error }
    );
  }
}

function isNotFoundError(cause: unknown) {
  return z.object({ status: z.literal(404) }).safeParse(cause).success;
}

function browserViewport(input: z.infer<typeof inputSchema>) {
  const height = input.viewport_height;
  const width = input.viewport_width;
  if (height === undefined && width === undefined) return undefined;
  if (height === undefined || width === undefined) {
    throw new Error("Viewport width and height must be provided together.");
  }
  return { height, width };
}

type KernelBrowser =
  | BrowserCreateResponse
  | BrowserRetrieveResponse
  | BrowserUpdateResponse;

function browserDescriptor(browser: KernelBrowser) {
  return {
    browser_live_view_url: browser.browser_live_view_url,
    session_id: browser.session_id,
    status: browser.deleted_at ? "deleted" : "active",
    viewport: browser.viewport ?? undefined,
  };
}

function lifecycleResult(browser: KernelBrowser, publicResearch: boolean) {
  const value = browserDescriptor(browser);
  if (publicResearch) {
    return {
      browser: value,
      next_actions: [
        `Read this public page with browser_snapshot or browser_text using session_id "${value.session_id}".`,
        `Use manage_browsers with action "delete" and session_id "${value.session_id}" when finished.`,
      ],
    };
  }
  return {
    browser: value,
    next_actions: [
      `Use playwright_execute with session_id "${value.session_id}" as the primary surface for deterministic inspection and interaction, including related safe actions, extraction, JavaScript, loops, and pagination.`,
      `If Playwright is unreliable or semantic interaction is more suitable, call browser_snapshot with session_id "${value.session_id}" to mint current refs; use browser_find or browser_text to narrow large pages.`,
      `Then use browser_act with session_id "${value.session_id}" as a relaxed fallback for short ref-based click, fill, and submit plans; inspect its successor state instead of waiting on per-action postconditions.`,
      `Use computer_action with session_id "${value.session_id}" only when visual reasoning or coordinate control is necessary.`,
      `Use manage_browsers with action "delete" and session_id "${value.session_id}" when finished.`,
    ],
  };
}

export function kernelProfileNameForWorkspace(workspaceId: string) {
  return `openinstinct-${createHash("sha256")
    .update(`kernel-profile\0${workspaceId}`)
    .digest("hex")
    .slice(0, 40)}`;
}

async function ensureWorkspaceProfile(
  workspaceId: string,
  signal?: AbortSignal
) {
  const name = kernelProfileNameForWorkspace(workspaceId);
  try {
    return await kernel.profiles.retrieve(name, { signal });
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
  }

  try {
    return await kernel.profiles.create({ name }, { signal });
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
    return kernel.profiles.retrieve(name, { signal });
  }
}

async function findActiveProfileWriter(
  profileId: string | undefined,
  signal: AbortSignal | undefined
) {
  if (!profileId) return undefined;
  for await (const browser of kernel.browsers.list(
    { query: profileId, status: "active" },
    { signal }
  )) {
    if (browser.profile?.id === profileId && browser.profile_save_changes) {
      return browser;
    }
  }
  return undefined;
}
