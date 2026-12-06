import { z } from "zod";
import { env } from "@shared/environment";
import type { ConnectionLookup, ConnectionRead } from "@shared/vault/lookup";
import type { issuedCredentialSchema } from "@shared/vault/schema";
import { providerJson } from "./http";

function tossGateway() {
  const {
    MARKET_QUOTE_GATEWAY_URL: origin,
    MARKET_QUOTE_GATEWAY_TOKEN: token,
  } = env;
  if (!origin || !token) throw new Error("The Toss gateway is not configured.");
  return { origin, headers: { "x-trading-history-gateway-key": token } };
}
export const tossSessionSchema = z.object({
  accessToken: z.string().min(1),
  expiresAt: z.number(),
});
type TossCredential = Extract<
  z.infer<typeof issuedCredentialSchema>["credential"],
  { kind: "client_credentials" }
>;

export async function authenticateToss(
  credential: TossCredential,
  signal: AbortSignal
) {
  const gateway = tossGateway();
  const result = await providerJson(
    z.object({
      access_token: z.string().min(1),
      token_type: z.string().regex(/^bearer$/iu),
      expires_in: z.int().positive().optional(),
    }),
    new URL("/toss/oauth2/token", gateway.origin).href,
    {
      method: "POST",
      headers: gateway.headers,
      signal,
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: credential.client_id,
        client_secret: credential.client_secret,
      }),
    }
  );
  return {
    accessToken: result.access_token,
    expiresAt: Date.now() + (result.expires_in ?? 0) * 1000,
  };
}

const accounts = z.object({
  result: z.array(
    z.object({
      accountSeq: z.int().positive(),
      accountType: z.string().max(60),
    })
  ),
});
const decimal = z
  .string()
  .max(48)
  .regex(/^-?\d+(?:\.\d+)?$/u);
const holdings = z.object({
  result: z.object({
    items: z.array(
      z.object({
        symbol: z.string().regex(/^[A-Z0-9.-]{1,16}$/iu),
        name: z.string().min(1).max(160),
        quantity: decimal,
        currency: z.enum(["USD", "KRW"]),
        marketValue: z.object({ amount: decimal }),
        profitLoss: z.object({ amount: decimal }),
      })
    ),
  }),
});
const number = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 6 });
const holdingsNext =
  "특정 종목의 보유 수량과 평가손익을 보거나, 손실이 큰 종목부터 정리할 수 있어요.";

export async function readTossAccount(
  credential: TossCredential,
  lookup: ConnectionLookup,
  signal: AbortSignal
): Promise<ConnectionRead> {
  const gateway = tossGateway();
  const headers = {
    ...gateway.headers,
    // The gateway owns the Toss session and refreshes a rejected read once.
    // Sharing this path with existing clients avoids competing token issuance.
    authorization:
      "Basic " +
      Buffer.from(
        credential.client_id + ":" + credential.client_secret
      ).toString("base64"),
    accept: "application/json",
  };
  const { result: list } = await providerJson(
    accounts,
    new URL("/toss/api/v1/accounts", gateway.origin).href,
    { headers, signal }
  );
  if (lookup.operation === "accounts" || !list.length)
    return {
      status: "ok",
      lookup,
      summary: list.length
        ? `접근 가능한 계좌는 ${String(list.length)}개예요. 계좌 유형은 ${[...new Set(list.map((a) => a.accountType.replaceAll(/\s+/gu, " ")))].slice(0, 10).join(", ")}입니다.`
        : "조회 가능한 증권 계좌가 없어요.",
      next: list.length
        ? "이 계좌들의 보유 주식과 평가금액을 조회할 수 있어요."
        : "토스증권에서 이 키에 연결한 계좌를 확인한 뒤 다시 조회할 수 있어요.",
    };
  if (lookup.operation !== "holdings")
    throw new Error("Unsupported account read.");
  const rows = [];
  let failed = 0;
  // Bound fan-out across accounts and report the exact coverage in the reply.
  for (const [index, account] of list.slice(0, 8).entries()) {
    const url = new URL("/toss/api/v1/holdings", gateway.origin);
    if (lookup.symbol)
      url.searchParams.set("symbol", lookup.symbol.toUpperCase());
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Respect the issuer's per-client read limit.
      const data = await providerJson(holdings, url, {
        signal,
        headers: {
          ...headers,
          "X-Tossinvest-Account": String(account.accountSeq),
        },
      });
      rows.push(
        ...data.result.items.map((item) =>
          Object.assign({ account: index + 1 }, item)
        )
      );
    } catch (error) {
      if (list.length === 1) throw error;
      failed++;
    }
  }
  const inspected = Math.min(list.length, 8) - failed;
  if (!inspected) throw new Error("Holdings unavailable.");
  const coverage = `계좌 ${String(inspected)}/${String(list.length)}개에서 조회한 ${lookup.symbol ? lookup.symbol.toUpperCase() + " " : ""}보유 주식`;
  const order = lookup.order ?? "value";
  const ranked = rows.toSorted(
    (a, b) =>
      a.currency.localeCompare(b.currency) ||
      (order === "value"
        ? Number(b.marketValue.amount) - Number(a.marketValue.amount)
        : order === "loss"
          ? Number(a.profitLoss.amount) - Number(b.profitLoss.amount)
          : Number(b.profitLoss.amount) - Number(a.profitLoss.amount))
  );
  const totals = new Map<string, number>();
  for (const row of rows)
    totals.set(
      row.currency,
      (totals.get(row.currency) ?? 0) + Number(row.marketValue.amount)
    );
  const lines = Object.values(Object.groupBy(ranked, (row) => row.currency))
    .flatMap((group) =>
      group.slice(0, Math.min(lookup.limit ?? 12, Math.floor(12 / totals.size)))
    )
    .map((row) => {
      const name = row.name.replaceAll(/\s+/gu, " ").slice(0, 60);
      const total = totals.get(row.currency) ?? 0;
      const weight =
        !lookup.symbol && total > 0
          ? " · " +
            row.currency +
            " 내 비중 " +
            ((100 * Number(row.marketValue.amount)) / total).toFixed(1) +
            "%"
          : "";
      return `${list.length > 1 ? "계좌 " + String(row.account) + " · " : ""}${name} (${row.symbol}) · ${row.quantity}주 · 평가 ${number.format(Number(row.marketValue.amount))} ${row.currency} · 손익 ${number.format(Number(row.profitLoss.amount))} ${row.currency}${weight}`;
    });
  const ordering = {
    value: "평가금액이 큰 순",
    loss: "평가손익이 낮은 순",
    gain: "평가손익이 높은 순",
  }[order];
  return {
    status: "ok",
    lookup,
    summary: lines.length
      ? [
          `${coverage} · ${String(rows.length)}건 (통화별 ${ordering})`,
          ...lines,
          ...(rows.length > lines.length
            ? [`외 ${String(rows.length - lines.length)}건`]
            : []),
        ].join("\n")
      : `${coverage}이 없어요.`,
    next: rows.length
      ? holdingsNext
      : "연결된 계좌의 유형과 개수를 확인할 수 있어요.",
  };
}
