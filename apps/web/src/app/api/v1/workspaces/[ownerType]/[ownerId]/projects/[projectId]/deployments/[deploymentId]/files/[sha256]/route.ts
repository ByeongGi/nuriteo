import { forwardDeploymentFile } from "#src/lib/api/deploy-bff.ts";
import type { DeploymentRouteParams } from "#src/lib/api/deploy-bff.ts";

export const dynamic = "force-dynamic";

export async function PUT(
  request: Request,
  context: { readonly params: Promise<DeploymentRouteParams & { readonly sha256: string }> }
): Promise<Response> {
  return forwardDeploymentFile(request, await context.params);
}
