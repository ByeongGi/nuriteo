import {
  ENVIRONMENT_VARIABLE_BODY_BYTES,
  forwardProjectRequest,
  hasNoProjectQuery,
  invalidProjectRoute,
  projectEnvironmentPath
} from "#src/lib/api/project-bff.ts";

interface Context {
  readonly params: Promise<{ ownerId: string; ownerType: string; projectId: string }>;
}

export async function POST(request: Request, context: Context): Promise<Response> {
  const { ownerId, ownerType, projectId } = await context.params;
  const path = projectEnvironmentPath(ownerType, ownerId, projectId, "environment/variables");
  return path === undefined || !hasNoProjectQuery(request)
    ? invalidProjectRoute(request)
    : forwardProjectRequest(request, {
        method: "POST",
        path,
        withBody: true,
        maxBodyBytes: ENVIRONMENT_VARIABLE_BODY_BYTES
      });
}
