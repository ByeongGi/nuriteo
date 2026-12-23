import {
  forwardProjectRequest,
  hasNoProjectQuery,
  invalidProjectRoute,
  projectEnvironmentPath
} from "#src/lib/api/project-bff.ts";

interface Context {
  readonly params: Promise<{ ownerId: string; ownerType: string; projectId: string }>;
}

/** Values with secrets opened, for the Studio's processes; the core answers 403 to readers. */
export async function GET(request: Request, context: Context): Promise<Response> {
  const { ownerId, ownerType, projectId } = await context.params;
  const path = projectEnvironmentPath(ownerType, ownerId, projectId, "runtime-environment");
  return path === undefined || !hasNoProjectQuery(request)
    ? invalidProjectRoute(request)
    : forwardProjectRequest(request, { method: "GET", path });
}
