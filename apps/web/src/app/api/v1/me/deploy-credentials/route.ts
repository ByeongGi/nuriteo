import { forwardDeployCredential } from "#src/lib/api/deploy-bff.ts";

export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return forwardDeployCredential(request, undefined, "GET");
}
