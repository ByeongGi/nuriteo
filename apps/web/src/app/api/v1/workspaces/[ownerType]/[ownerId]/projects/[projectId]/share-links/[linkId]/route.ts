import { uuidPathSegment } from "#src/lib/api/collaboration-bff.ts";
import {
  forwardProjectRequest,
  hasNoProjectQuery,
  invalidProjectRoute,
  projectItemPath
} from "#src/lib/api/project-bff.ts";

interface Context {
  readonly params: Promise<{ linkId: string; ownerId: string; ownerType: string; projectId: string }>;
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  const { linkId, ownerId, ownerType, projectId } = await context.params;
  const project = projectItemPath(ownerType, ownerId, projectId);
  const link = uuidPathSegment(linkId);
  return project === undefined || link === undefined || !hasNoProjectQuery(request)
    ? invalidProjectRoute(request)
    : forwardProjectRequest(request, { method: "DELETE", path: `${project}/share-links/${link}` });
}
