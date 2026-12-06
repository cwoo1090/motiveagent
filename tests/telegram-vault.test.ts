import { createHmac } from "node:crypto";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { toolContextFor } from "@tests/helpers/tool-context";
import { serializeLoginVaultPayload } from "@shared/vault/schema";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";
import type {
  findVaultApiKey,
  replaceExposedApiKey,
  saveVaultItems,
} from "@db/services/vault";

const save = vi.hoisted(() => vi.fn<typeof saveVaultItems>());
const findKey = vi.hoisted(() => vi.fn<typeof findVaultApiKey>());
const replaceKey = vi.hoisted(() => vi.fn<typeof replaceExposedApiKey>());

vi.mock("@db/services/vault", () => ({
  saveVaultItems: save,
  findVaultApiKey: findKey,
  replaceExposedApiKey: replaceKey,
}));
vi.mock(import("@db/services/telegram-invitations"), () => ({
  isInvitedTelegramUser: vi
    .fn<typeof isInvitedTelegramUser>()
    .mockResolvedValue(true),
}));

const botToken = "123:test_token_for_telegram";
const userId = "125987";
const origin = "https://motive.example";
const instant = new Date("2026-07-04T12:00:00Z");
const scope = accessScopeForUser("telegram:" + userId);

async function installation(appOrigin: string = origin) {
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", "postgres://test:test@localhost/test");
  vi.stubEnv("KERNEL_API_KEY", "test-key");
  vi.setSystemTime(instant);
  vi.stubEnv("TELEGRAM_BOT_TOKEN", botToken);
  vi.stubEnv("BETTER_AUTH_URL", appOrigin);
  const [tools, app, links] = await Promise.all([
    import("@agent/tools/vault"),
    import("@app/telegram/vault/submit/[trpc]/route"),
    import("@shared/vault/telegram"),
  ]);
  return { tools, app, links };
}

function signedLaunch(
  user: string = userId,
  token: string = botToken,
  age = 0
) {
  const date = String(Math.floor(Date.now() / 1000) - age);
  const profile = JSON.stringify({ first_name: "Motive", id: Number(user) });
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", key)
    .update(`auth_date=${date}\nquery_id=case\nuser=${profile}`)
    .digest("hex");
  return new URLSearchParams({
    user: profile,
    hash,
    query_id: "case",
    auth_date: date,
  }).toString();
}

afterEach(() => {
  save.mockClear();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Telegram Mini App vault enrollment", () => {
  it("keeps only the actual key and strips quoted credentials before building a turn", async () => {
    const { telegramApiKeyInput } = await import("@agent/lib/telegram/api-key");
    const { verifiedTelegramEnvelope } =
      await import("@agent/lib/telegram-uploads");
    const key = "123456789:" + "x".repeat(34) + "-";
    expect(telegramApiKeyInput(key)).toMatchObject({
      kind: "key",
      service: "Telegram",
      key,
    });
    expect(telegramApiKeyInput("API 키는 test_1234567890야")).toMatchObject({
      kind: "key",
      key: "test_1234567890",
    });
    expect(telegramApiKeyInput("API 키 등록하는 법 알려줘")).toBeUndefined();
    const update = {
      message: {
        text: "교체할게",
        reply_to_message: { text: key },
        quote: { text: key.slice(10) },
      },
    };
    expect(
      JSON.parse(verifiedTelegramEnvelope(JSON.stringify(update)))
    ).toEqual({ message: { text: "교체할게" } });
  });
  it("checks for the task's service key and binds creation and replacement to the signed recipient", async () => {
    const { tools, app, links } = await installation();
    const ctx = toolContextFor({
      auth: {
        current: {
          principalType: "user",
          principalId: scope.userId,
          authenticator: "telegram",
          attributes: { workspaceId: scope.workspaceId },
        },
        initiator: null,
      },
    });
    const form = { kind: "token", label: "Example", target: "vault" } as const;
    const input = {
      kind: "token",
      label: "Example",
      account: "",
      secret: "fake-personal-api-key",
    };
    const id = "exposed-" + "a".repeat(64);
    async function submitForm(replace: boolean) {
      findKey.mockResolvedValueOnce(
        replace ? { id, hint: "교체 필요" } : undefined
      );
      const result = await tools.requestVaultSetup.execute(form, ctx);
      if (!("url" in result) || !result.url)
        throw new Error("Missing key enrollment link");
      const ticket = new URL(result.url).searchParams.get("request") ?? "";
      const grant = links.readTelegramVaultRequest(ticket);
      expect(grant?.form).toEqual(form);
      const submit = (user: string, label = input.label) =>
        app.POST(
          new Request(origin + "/telegram/vault/submit/vault.create", {
            method: "POST",
            headers: {
              origin,
              "content-type": "application/json",
              "x-motive-vault-request": ticket,
              "x-telegram-init-data": signedLaunch(user),
            },
            body: JSON.stringify({ ...input, label }),
          })
        );
      expect((await submit("987")).status).toBe(403);
      expect((await submit(userId, "Other")).status).toBe(403);
      expect((await submit(userId)).status).toBe(200);
      return grant?.id;
    }
    const createGrant = await submitForm(false);
    expect(save).toHaveBeenCalledExactlyOnceWith(scope, [input], createGrant);
    const rotationGrant = await submitForm(true);
    expect(replaceKey).toHaveBeenCalledExactlyOnceWith(
      scope,
      id,
      input,
      rotationGrant
    );
    findKey.mockResolvedValueOnce({ id, hint: "" });
    expect(await tools.requestVaultSetup.execute(form, ctx)).toMatchObject({
      status: "already_saved",
    });
    expect(findKey).toHaveBeenCalledWith(scope, "Example");
  });
  it("submits a real signed launch for one user's approved operation only", async () => {
    const { tools, app, links } = await installation();
    const ctx = toolContextFor({
      auth: {
        current: {
          authenticator: "telegram",
          principalType: "user",
          principalId: scope.userId,
          attributes: { workspaceId: scope.workspaceId },
        },
        initiator: null,
      },
    });
    const result = await tools.requestVaultSetup.execute(
      { kind: "contact", target: "vault" },
      ctx
    );
    const url = new URL(z.object({ url: z.url() }).parse(result).url);
    const ticket = url.searchParams.get("request") ?? "";
    expect(links.telegramVaultButtonUrl(`[Open](${url.href})`, userId)).toBe(
      url.href
    );
    expect(links.telegramVaultButtonUrl(url.href, "987")).toBeUndefined();
    expect(
      links.telegramVaultButtonUrl(
        url.href.replace(origin, "https://other.example"),
        userId
      )
    ).toBeUndefined();
    function submit(
      launch: string,
      grant = ticket,
      operation = "vault.create",
      site = origin
    ) {
      const data = {
        kind: "contact",
        label: "My contact",
        account: "",
        secret: JSON.stringify({
          kind: "contact",
          version: 1,
          fullName: "Agent",
        }),
      };
      return app.POST(
        new Request(origin + "/telegram/vault/submit/" + operation, {
          method: "POST",
          headers: {
            origin: site,
            "content-type": "application/json",
            "x-telegram-init-data": launch,
            "x-motive-vault-request": grant,
          },
          body: JSON.stringify(data),
        })
      );
    }
    const launch = signedLaunch();
    const invalid = await Promise.all([
      submit(signedLaunch("987")),
      submit(signedLaunch(userId, "other-token")),
      submit(signedLaunch(userId, botToken, 1801)),
      submit(signedLaunch(userId, botToken, -2)),
      submit(launch + "&user=duplicate"),
      submit(launch.replace("Motive", "Altered")),
      submit(launch, "X" + ticket),
      submit(launch, ticket, "vault.import"),
      submit(launch, ticket, "vault.remove"),
      submit(launch, ticket, "vault.create", "https://other.example"),
    ]);
    expect(invalid.map((r) => r.status)).toEqual(
      Array(invalid.length).fill(403)
    );
    expect(save).not.toHaveBeenCalled();
    vi.mocked(isInvitedTelegramUser).mockResolvedValueOnce(false);
    expect((await submit(launch)).status).toBe(403);
    expect(save).not.toHaveBeenCalled();
    const accepted = await submit(launch);
    expect(accepted.status).toBe(200);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      scope,
      [expect.objectContaining({ kind: "contact" })],
      links.readTelegramVaultRequest(ticket)?.id
    );
    vi.setSystemTime(instant.getTime() + 3_601_000);
    expect((await submit(signedLaunch())).status).toBe(403);
  });

  it("requires HTTPS for enrollment and separates import grants from creation", async () => {
    let { links } = await installation("http://localhost:3000");
    expect(links.telegramVaultUrl(userId, "import")).toBeUndefined();
    ({ links } = await installation());
    const url = new URL(links.telegramVaultUrl(userId, "import") ?? "");
    const request = url.searchParams.get("request") ?? "";
    const { POST } = await import("@app/telegram/vault/submit/[trpc]/route");
    const login = {
      kind: "login",
      label: "Imported",
      account: "",
      secret: serializeLoginVaultPayload({
        version: 2,
        kind: "login",
        origin: "https://example.com",
        authentication: { type: "password", password: "fixture" },
        identifier: { type: "email", value: "test@example.com" },
      }),
    };
    const response = await POST(
      new Request(origin + "/telegram/vault/submit/vault.import", {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-telegram-init-data": signedLaunch(),
          "x-motive-vault-request": request,
        },
        body: JSON.stringify([login]),
      })
    );
    expect(response.status).toBe(200);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      scope,
      [login],
      links.readTelegramVaultRequest(request)?.id
    );
    expect(
      links.readTelegramVaultRequest(url.searchParams.get("request") ?? "")
    ).toMatchObject({ owner: userId, form: "import" });
  });
});
