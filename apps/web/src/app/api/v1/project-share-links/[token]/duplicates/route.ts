import { duplicateSharedProjectResponse } from "#src/lib/api/share-link-bff.ts";

interface Context {
  readonly params: Promise<{ readonly token: string }>;
}

export async function POST(request: Request, context: Context): Promise<Response> {
  const { token } = await context.params;
  return duplicateSharedProjectResponse(request, token);
}
