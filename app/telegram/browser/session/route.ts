import { telegramMiniAppScope } from "@app/telegram/_lib/init-data";
import { readTelegramBrowserTicket } from "@db/services/telegram-browser-handoffs";

export async function POST(request: Request) {
  const headers = { "cache-control": "private, no-store" };
  const scope = await telegramMiniAppScope(
    request.headers.get("x-telegram-init-data")
  );
  if (!scope) return new Response(null, { status: 403, headers });
  const handoff = await readTelegramBrowserTicket(
    await request.text(),
    scope.userId
  );
  if (!handoff) return new Response(null, { status: 410, headers });
  return Response.json({ url: handoff.liveViewUrl }, { headers });
}
