import { forwardCollaborationMutation } from "#src/lib/api/collaboration-bff.ts";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return forwardCollaborationMutation(request, {
    method: "GET",
    path: "/api/v1/admin/ai-settings",
    requireCsrf: false,
    withBody: false
  });
}

export function PUT(request: Request) {
  return forwardCollaborationMutation(request, {
    method: "PUT",
    path: "/api/v1/admin/ai-settings",
    requireCsrf: true,
    withBody: true,
    withEtag: true,
    etagKind: "ai-settings",
    maxBodyBytes: 8_192,
    commitOutcomeUnknown: true
  });
}
