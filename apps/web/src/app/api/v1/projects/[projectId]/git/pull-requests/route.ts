import {
  forwardCollaborationMutation,
  invalidCollaborationRoute,
  uuidPathSegment
} from "#src/lib/api/collaboration-bff.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { readonly params: Promise<{ projectId: string }> }) {
  const projectId = uuidPathSegment((await context.params).projectId);
  if (projectId === undefined) return invalidCollaborationRoute(request);
  return forwardCollaborationMutation(request, {
    method: "GET",
    path: `/api/v1/projects/${projectId}/git/pull-requests`,
    requireCsrf: false,
    withBody: false
  });
}

export async function POST(request: Request, context: { readonly params: Promise<{ projectId: string }> }) {
  const projectId = uuidPathSegment((await context.params).projectId);
  if (projectId === undefined) return invalidCollaborationRoute(request);
  return forwardCollaborationMutation(request, {
    commitOutcomeUnknown: true,
    maxBodyBytes: 65_536,
    method: "POST",
    path: `/api/v1/projects/${projectId}/git/pull-requests`,
    requireCsrf: true,
    withBody: true
  });
}
