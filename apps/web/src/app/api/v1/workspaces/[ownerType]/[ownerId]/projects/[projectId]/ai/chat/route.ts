import { forwardAiChat } from "#src/lib/api/ai-bff.ts";
import { hasNoProjectQuery, invalidProjectRoute, projectItemPath } from "#src/lib/api/project-bff.ts";

export const dynamic = "force-dynamic";

interface Context {
  readonly params: Promise<{ ownerId: string; ownerType: string; projectId: string }>;
}

export async function POST(request: Request, context: Context): Promise<Response> {
  const { ownerId, ownerType, projectId } = await context.params;
  const project = projectItemPath(ownerType, ownerId, projectId);
  if (project === undefined || !hasNoProjectQuery(request)) return invalidProjectRoute(request);
  return forwardAiChat(request, `${project}/ai/chat`);
}
