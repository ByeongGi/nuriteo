import {
  forwardCollaborationMutation,
  invalidCollaborationRoute,
  uuidPathSegment
} from "#src/lib/api/collaboration-bff.ts";
import { forwardProjectGitMutation } from "#src/lib/api/project-changes-bff.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { readonly params: Promise<{ projectId: string }> }) {
  const projectId = uuidPathSegment((await context.params).projectId);
  if (projectId === undefined) return invalidCollaborationRoute(request);
  return forwardCollaborationMutation(request, {
    method: "GET",
    path: `/api/v1/projects/${projectId}/git/branches`,
    requireCsrf: false,
    withBody: false
  });
}

export function POST(request: Request, context: { readonly params: Promise<{ projectId: string }> }) {
  return forwardProjectGitMutation(request, context, "/git/branches", { commitOutcomeUnknown: true });
}
