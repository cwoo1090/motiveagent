import { z } from "zod";
import { telegramMiniAppScope } from "@app/telegram/_lib/init-data";
import { getAuthSession } from "@db/services/auth/session";
import { readBacktestResult } from "@db/services/backtests";
import { accessScopeForUser } from "@shared/identity/access-scope";

export async function GET(
  request: Request,
  { params }: RouteContext<"/telegram/backtest/[runId]/data">
) {
  const headers = { "cache-control": "private, no-store" };
  const { runId } = await params;
  if (!z.uuid().safeParse(runId).success)
    return new Response(null, { status: 404, headers });
  const initData = request.headers.get("x-telegram-init-data");
  const session = initData ? null : await getAuthSession(request.headers);
  const scope = session
    ? accessScopeForUser(`better-auth:${session.user.id}`)
    : await telegramMiniAppScope(initData);
  if (!scope) return new Response(null, { status: 403, headers });
  const result = await readBacktestResult(scope, runId);
  return result
    ? Response.json(result, { headers })
    : new Response(null, { status: 404, headers });
}
