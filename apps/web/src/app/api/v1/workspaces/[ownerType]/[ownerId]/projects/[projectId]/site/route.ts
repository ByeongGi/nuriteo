import { forwardSiteRequest, siteRoutePath } from "#src/lib/api/deploy-bff.ts";
import type { ProjectRouteParams } from "#src/lib/api/deploy-bff.ts";

export const dynamic = "force-dynamic";

interface Context {
  readonly params: Promise<ProjectRouteParams>;
}

export async function GET(request: Request, context: Context): Promise<Response> {
  return forwardSiteRequest(request, siteRoutePath(request, await context.params, "site"), "GET");
}

export async function PUT(request: Request, context: Context): Promise<Response> {
  return forwardSiteRequest(request, siteRoutePath(request, await context.params, "site"), "PUT", true);
}
