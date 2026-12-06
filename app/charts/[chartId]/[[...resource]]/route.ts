import { getAuthSession } from "@db/services/auth/session";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { readPrivateChartResource } from "@app/_lib/price-charts/resource";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: RouteContext<"/charts/[chartId]/[[...resource]]">
) {
  const session = await getAuthSession(request.headers);
  const scope = session && accessScopeForUser(`better-auth:${session.user.id}`);
  return readPrivateChartResource(request, scope, await context.params);
}
