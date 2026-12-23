import { forwardSiteRequest, siteRoutePath } from "#src/lib/api/deploy-bff.ts";
import type { ProjectRouteParams } from "#src/lib/api/deploy-bff.ts";

export const dynamic = "force-dynamic";

interface Context {
  readonly params: Promise<ProjectRouteParams>;
}

export async function GET(request: Request, context: Context): Promise<Response> {
  return forwardSiteRequest(request, siteRoutePath(request, await context.params, "deployments"), "GET");
}

export async function POST(request: Request, context: Context): Promise<Response> {
  return forwardSiteRequest(request, siteRoutePath(request, await context.params, "deployments"), "POST", true);
}
