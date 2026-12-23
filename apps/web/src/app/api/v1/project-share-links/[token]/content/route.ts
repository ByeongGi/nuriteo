import { sharedProjectContentResponse } from "#src/lib/api/share-link-bff.ts";

interface Context {
  readonly params: Promise<{ readonly token: string }>;
}

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: Context): Promise<Response> {
  const { token } = await context.params;
  return sharedProjectContentResponse(request, token);
}
