import {
  forwardProjectRequest,
  hasNoProjectQuery,
  invalidProjectRoute,
  projectItemPath
} from "#src/lib/api/project-bff.ts";
import { isDuplicatedProjectLocation } from "#src/lib/api/share-link-bff.ts";

interface Context {
  readonly params: Promise<{ ownerId: string; ownerType: string; projectId: string }>;
}

export async function POST(request: Request, context: Context): Promise<Response> {
  const { ownerId, ownerType, projectId } = await context.params;
  const project = projectItemPath(ownerType, ownerId, projectId);
  if (project === undefined || !hasNoProjectQuery(request)) return invalidProjectRoute(request);
  return forwardProjectRequest(request, {
    method: "POST",
    path: `${project}/duplicates`,
    safeLocation: isDuplicatedProjectLocation,
    withBody: true,
    withIdempotencyKey: true
  });
}
