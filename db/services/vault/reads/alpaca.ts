import { z } from "zod";
import type { ConnectionRead, ConnectionLookup } from "@shared/vault/lookup";
import type { issuedCredentialSchema } from "@shared/vault/schema";
import { providerJson } from "./http";

const decimal = z
  .string()
  .max(48)
  .regex(/^-?\d+(?:\.\d+)?$/u);
const account = z.object({
  status: z.string().max(40),
  currency: z.string().regex(/^[A-Z]{3}$/u),
  equity: decimal,
  cash: decimal,
});
const position = z.object({
  symbol: z.string().min(1).max(32),
  qty: decimal,
  market_value: decimal,
  unrealized_pl: decimal,
});
const number = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 6 });
export async function readAlpaca(
  environment: "paper" | "live",
  credential: Extract<
    z.infer<typeof issuedCredentialSchema>["credential"],
    { kind: "client_credentials" }
  >,
  lookup: ConnectionLookup,
  signal: AbortSignal
): Promise<ConnectionRead> {
  const origin =
    environment === "paper"
      ? "https://paper-api.alpaca.markets"
      : "https://api.alpaca.markets";
  const label = environment === "paper" ? "Alpaca 모의계좌" : "Alpaca 실계좌";
  const init = {
    headers: {
      "APCA-API-KEY-ID": credential.client_id,
      "APCA-API-SECRET-KEY": credential.client_secret,
      accept: "application/json",
    },
    signal,
  };
  if (lookup.operation === "accounts") {
    const data = await providerJson(account, origin + "/v2/account", init);
    return {
      status: "ok",
      lookup,
      summary: `${label} · ${data.status}\n순자산 ${number.format(Number(data.equity))} ${data.currency} · 현금 ${number.format(Number(data.cash))} ${data.currency}`,
      next: "보유 포지션별 수량과 미실현손익을 조회할 수 있어요.",
    };
  }
  if (lookup.operation !== "holdings")
    throw new Error("Unsupported portfolio read.");
  const data = await providerJson(
    z.array(position),
    origin + "/v2/positions",
    init
  );
  const limit = lookup.limit ?? 12;
  const selected = data
    .filter(
      (item) =>
        !lookup.symbol ||
        item.symbol.toUpperCase() === lookup.symbol.toUpperCase()
    )
    .toSorted((a, b) =>
      lookup.order === "loss"
        ? Number(a.unrealized_pl) - Number(b.unrealized_pl)
        : lookup.order === "gain"
          ? Number(b.unrealized_pl) - Number(a.unrealized_pl)
          : Math.abs(Number(b.market_value)) - Math.abs(Number(a.market_value))
    );
  return {
    status: "ok",
    lookup,
    summary: selected.length
      ? [
          `${label} · 보유 포지션 ${String(selected.length)}건`,
          ...selected
            .slice(0, limit)
            .map(
              (item) =>
                `${item.symbol} · 수량 ${item.qty} · 평가 ${number.format(Number(item.market_value))} USD · 미실현손익 ${number.format(Number(item.unrealized_pl))} USD`
            ),
          ...(selected.length > limit
            ? [`상위 ${String(limit)}건을 표시했어요.`]
            : []),
        ].join("\n")
      : `${label}에서 ${lookup.symbol ? lookup.symbol.toUpperCase() + " " : ""}보유 포지션이 조회되지 않았어요.`,
    next: "계좌의 순자산과 현금을 확인하거나 특정 종목의 포지션만 볼 수 있어요.",
  };
}
