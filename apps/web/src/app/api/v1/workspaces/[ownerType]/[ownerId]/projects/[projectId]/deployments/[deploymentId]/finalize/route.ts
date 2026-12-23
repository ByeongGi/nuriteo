import { deploymentRoutePath, forwardSiteRequest } from "#src/lib/api/deploy-bff.ts";
import type { DeploymentRouteParams } from "#src/lib/api/deploy-bff.ts";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { readonly params: Promise<DeploymentRouteParams> }
): Promise<Response> {
  return forwardSiteRequest(request, deploymentRoutePath(request, await context.params, "/finalize"), "POST", true);
}
