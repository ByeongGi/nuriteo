import {
  forwardProjectRequest,
  hasNoProjectQuery,
  invalidProjectRoute,
  projectEnvironmentPath
} from "#src/lib/api/project-bff.ts";

interface Context {
  readonly params: Promise<{ name: string; ownerId: string; ownerType: string; projectId: string }>;
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  const { name, ownerId, ownerType, projectId } = await context.params;
  const path = projectEnvironmentPath(ownerType, ownerId, projectId, "environment/variables", name);
  return path === undefined || !hasNoProjectQuery(request)
    ? invalidProjectRoute(request)
    : forwardProjectRequest(request, { method: "DELETE", path });
}
