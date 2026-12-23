import { forwardDeployCredential } from "#src/lib/api/deploy-bff.ts";

export const dynamic = "force-dynamic";

interface Context {
  readonly params: Promise<{ provider: string }>;
}

export async function PUT(request: Request, context: Context): Promise<Response> {
  return forwardDeployCredential(request, (await context.params).provider, "PUT");
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return forwardDeployCredential(request, (await context.params).provider, "DELETE");
}
