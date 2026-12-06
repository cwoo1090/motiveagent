import { randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  afterAll,
  beforeAll,
  beforeEach,
  afterEach,
  expect,
  it,
  vi,
} from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { stagePastedCredential } from "@db/services/vault";
import { z } from "zod";
import * as installation from "@db/services/installation-secrets";
import {
  prepareExistingCredential,
  submitExistingCredential,
} from "@db/services/vault/connections";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  createVaultSetupUrl,
  parseVaultSetupSearchParams,
} from "@shared/vault/schema";

vi.mock(import("@shared/environment"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    env: {
      ...actual.env,
      MARKET_QUOTE_GATEWAY_URL: "https://gateway.example.test",
      MARKET_QUOTE_GATEWAY_TOKEN: "fixture-gateway-token",
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pg = new PGlite();
const database = drizzle(pg, { schema });
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
}, 20_000);
afterAll(async () => {
  await pg.close();
});
beforeEach(() => {
  // SAFETY: PGlite implements the same schema and PostgreSQL transactions for this test.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Same migrated schema with a PGlite test transport.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  vi.spyOn(installation, "getInstallationSecrets").mockResolvedValue({
    version: 1,
    betterAuthSecret: "test",
    secretEncryptionKey: randomBytes(32).toString("base64"),
  });
});
const setup = {
  kind: "credential",
  target: "vault",
  label: "토스증권",
  credentialKind: "client_credentials",
} as const;

const accountData = {
  result: [
    { accountType: "일반", accountSeq: 91, accountNo: "private-account" },
  ],
};
it("uses the stored key to read holdings, replays the same receipt and reuses the gateway session for a different request", async () => {
  const scope = accessScopeForUser("telegram:123");
  const first = await prepareExistingCredential(scope, setup);
  if (!first.form) throw new Error("Missing private form.");
  const form = first.form;
  expect(
    parseVaultSetupSearchParams(
      Object.fromEntries(
        new URL(createVaultSetupUrl("https://example.test", form)).searchParams
      )
    ).data
  ).toEqual({ ...form, savedId: undefined });
  const credential = {
    kind: "client_credentials",
    client_id: "test-identifier",
    client_secret: "test-secret",
  } as const;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({
        access_token: "test-access-token",
        token_type: "Bearer",
        expires_in: 86400,
      })
    );
  fetch.mockResolvedValueOnce(Response.json(accountData)).mockResolvedValueOnce(
    Response.json({
      result: {
        items: [
          {
            name: "Example",
            symbol: "ABC",
            quantity: "2",
            currency: "USD",
            marketValue: { amount: "140" },
            profitLoss: { amount: "12" },
          },
        ],
      },
    })
  );
  vi.stubGlobal("fetch", fetch);
  const submit = () => submitExistingCredential(scope, { form, credential });
  const blocked = await submit();
  expect(blocked.status).toBe("ip_blocked");
  expect(await submit()).toEqual(blocked);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe(
    "https://gateway.example.test/toss/oauth2/token"
  );
  expect(fetch.mock.calls[0]?.[1]?.headers).toEqual({
    "x-trading-history-gateway-key": "fixture-gateway-token",
  });
  const body = fetch.mock.calls[0]?.[1]?.body;
  if (!(body instanceof URLSearchParams))
    throw new Error("Expected an OAuth form body.");
  expect(body.toString()).toBe(
    new URLSearchParams({
      grant_type: "client_credentials",
      client_id: credential.client_id,
      client_secret: credential.client_secret,
    }).toString()
  );
  const retry = await prepareExistingCredential(scope, {
    ...setup,
    label: "Toss Securities",
  });
  if (!retry.form || !("savedId" in retry.form) || !retry.form.savedId)
    throw new Error("Missing saved-key verification.");
  expect(retry.verification).toEqual(blocked);
  const receipt = await submitExistingCredential(scope, { form: retry.form });
  expect(receipt.status).toBe("authenticated");
  expect(receipt.read).toMatchObject({
    status: "ok",
    lookup: { operation: "holdings" },
  });
  expect(receipt.read?.summary).toContain("ABC");
  expect(fetch.mock.calls[3]?.[1]?.headers).toEqual({
    "x-trading-history-gateway-key": "fixture-gateway-token",
    authorization:
      "Basic " +
      Buffer.from(
        credential.client_id + ":" + credential.client_secret
      ).toString("base64"),
    accept: "application/json",
    "X-Tossinvest-Account": "91",
  });
  expect(await submitExistingCredential(scope, { form: retry.form })).toEqual(
    receipt
  );
  expect(fetch).toHaveBeenCalledTimes(4);
  fetch.mockResolvedValueOnce(Response.json(accountData));
  const followUp = await prepareExistingCredential(scope, {
    ...setup,
    lookup: { operation: "accounts" },
  });
  expect(followUp.verification?.read?.lookup.operation).toBe("accounts");
  expect(followUp.verification?.read?.summary).toContain("1개");
  expect(fetch.mock.calls[4]?.[0]).toBe(
    "https://gateway.example.test/toss/api/v1/accounts"
  );
  expect(await submitExistingCredential(scope, { form: retry.form })).toEqual(
    receipt
  );
  expect(JSON.stringify(receipt)).not.toMatch(/test-secret|test-access-token/);
  await expect(
    submitExistingCredential(accessScopeForUser("telegram:456"), {
      form: retry.form,
    })
  ).rejects.toThrow("The saved credential is unavailable.");
  await expect(
    submitExistingCredential(scope, {
      form: { ...retry.form, label: "Other" },
    })
  ).rejects.toThrow("The saved credential is unavailable.");
  expect(fetch).toHaveBeenCalledTimes(5);
  const unknown = await submitExistingCredential(scope, {
    form: { ...form, issuanceId: randomUUID(), label: "Other" },
    credential,
  });
  expect(unknown.status).toBe("unsupported");
  expect(fetch).toHaveBeenCalledTimes(5);
}, 20_000);

it("resolves a pasted token in its conversation and prioritizes the requested profile over the default repository list", async () => {
  const scope = accessScopeForUser("telegram:321");
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const key = "github_pat_" + "Synthetic1234".repeat(3);
  const sanitized = await stagePastedCredential(
    scope,
    "내 프로필 확인해 줘 " + key,
    "telegram:201",
    "telegram/7/0"
  );
  expect(sanitized).toContain("내 프로필 확인해 줘");
  expect(sanitized).not.toContain(key);
  const ref = z.uuid().parse(/chatCredentialId=([\w-]+)/u.exec(sanitized)?.[1]);
  const github = {
    ...setup,
    label: "깃허브",
    credentialKind: "api_key",
    chatCredentialId: ref,
    lookup: { operation: "profile" },
  } as const;
  await expect(
    prepareExistingCredential(scope, github, "telegram/8/0")
  ).rejects.toThrow("different conversation");
  await expect(
    prepareExistingCredential(
      scope,
      { ...github, label: "Other" },
      "telegram/7/0"
    )
  ).rejects.toThrow("service");
  fetch.mockResolvedValueOnce(
    Response.json({ login: "motive-example", public_repos: 3 })
  );
  const profile = await prepareExistingCredential(
    scope,
    github,
    "telegram/7/0"
  );
  expect(profile.verification?.read?.summary).toContain("motive-example");
  expect(profile.verification?.read?.next).toContain("저장소");
  expect(JSON.stringify(profile)).not.toContain(key);
  expect(fetch.mock.calls[0]?.[0]).toBe("https://api.github.com/user");
  expect(
    await prepareExistingCredential(scope, github, "telegram/7/0")
  ).toEqual(profile);
  expect(fetch).toHaveBeenCalledTimes(1);

  fetch.mockResolvedValueOnce(
    Response.json([
      {
        full_name: "example/project",
        private: true,
        pushed_at: "2026-10-01T00:00:00Z",
      },
    ])
  );
  const repos = await prepareExistingCredential(scope, {
    ...setup,
    label: "GitHub",
    credentialKind: "api_key",
  });
  expect(repos.verification?.read?.summary).toContain("example/project");
  expect(fetch.mock.calls[1]?.[0]).toContain("/user/repos?");
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  const denied = await prepareExistingCredential(scope, {
    ...setup,
    label: "GitHub",
    credentialKind: "api_key",
  });
  expect(denied.verification?.read?.status).toBe("forbidden");

  await expect(
    prepareExistingCredential(scope, github, "telegram/8/0")
  ).rejects.toThrow("different conversation");
  expect(
    JSON.stringify(await database.select().from(schema.vaultEnrollments))
  ).not.toMatch(/motive-example|example\/project/);
}, 20_000);
it("keeps unlabeled pairs private and waits for the owner to map their fields before executing a filtered read", async () => {
  const scope = accessScopeForUser("telegram:445");
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const inlinePair = await stagePastedCredential(
    scope,
    "이거야\n\na0123456789012345\n\ns98765432109876543",
    "telegram:202",
    "telegram/7/0"
  );
  const pairRef = z
    .uuid()
    .parse(/chatCredentialId=([\w-]+)/u.exec(inlinePair)?.[1]);
  const pending = await prepareExistingCredential(
    scope,
    {
      ...setup,
      chatCredentialId: pairRef,
      lookup: { operation: "holdings", symbol: "ABC" },
    },
    "telegram/7/0"
  );
  if (!pending.form) throw new Error("Expected private order confirmation.");
  expect(pending.form).toMatchObject({ unordered: true });
  await expect(
    submitExistingCredential(scope, { form: pending.form })
  ).rejects.toThrow("does not match");
  fetch
    .mockResolvedValueOnce(
      Response.json({
        access_token: "second-token",
        token_type: "Bearer",
        expires_in: 600,
      })
    )
    .mockResolvedValueOnce(Response.json(accountData))
    .mockResolvedValueOnce(Response.json({ result: { items: [] } }));
  const filtered = await submitExistingCredential(scope, {
    form: pending.form,
    swap: true,
  });
  expect(filtered.read?.summary).toContain("없어요");
  expect(z.coerce.string().parse(fetch.mock.calls.at(-1)?.[0])).toContain(
    "https://gateway.example.test/toss/api/v1/holdings?symbol=ABC"
  );
  const sent = fetch.mock.calls.at(-3)?.[1]?.body;
  if (!(sent instanceof URLSearchParams))
    throw new Error("Missing token exchange.");
  expect(sent.get("client_id")).toBe("s98765432109876543");
  const records = await database.select().from(schema.vaultEnrollments);
  expect(JSON.stringify(records)).not.toMatch(
    /motive-example|example\/project|private-account|second-token/
  );
}, 20_000);

it("uses the selected Alpaca environment and requested operation without guessing a host or issuing an order", async () => {
  const scope = accessScopeForUser("better-auth:alpaca");
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  expect(
    await prepareExistingCredential(scope, { ...setup, label: "Alpaca" })
  ).toMatchObject({ status: "needs_clarification" });
  const form = {
    ...setup,
    label: "Alpaca Paper",
    issuanceId: randomUUID(),
    lookup: { operation: "accounts" },
  } as const;
  const credential = {
    kind: "client_credentials",
    client_id: "PK-synthetic",
    client_secret: "test-secret",
  } as const;
  fetch.mockResolvedValueOnce(
    Response.json({
      status: "ACTIVE",
      currency: "USD",
      equity: "140",
      cash: "30",
      account_number: "private-account",
    })
  );
  const read = await submitExistingCredential(scope, { form, credential });
  expect(fetch.mock.calls[0]?.[0]).toBe(
    "https://paper-api.alpaca.markets/v2/account"
  );
  expect(read.read?.summary).toContain("현금 30 USD");
  expect(read.read?.next).toContain("보유");
  fetch.mockResolvedValueOnce(
    Response.json([
      { symbol: "XYZ", qty: "-2", market_value: "-100", unrealized_pl: "-3" },
    ])
  );
  const holdings = await prepareExistingCredential(scope, {
    ...setup,
    label: "Alpaca Paper",
  });
  expect(holdings.verification?.read?.summary).toContain("XYZ");
  const missing = await prepareExistingCredential(scope, {
    ...setup,
    label: "Alpaca Paper",
    lookup: { operation: "unavailable" },
  });
  expect(missing.verification?.read?.status).toBe("unsupported");
  const live = await prepareExistingCredential(scope, {
    ...setup,
    label: "Alpaca Live",
  });
  expect(live.form).toBeDefined();
  expect(fetch).toHaveBeenCalledTimes(2);
});
