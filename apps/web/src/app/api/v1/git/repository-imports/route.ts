import { forwardCollaborationMutation } from "#src/lib/api/collaboration-bff.ts";

export const dynamic = "force-dynamic";

/**
 * Core bounds the fetch and import by its Git operation timeout (30s by
 * default), so the BFF waits a little longer than that instead of the 15s
 * collaboration default.
 */
const REPOSITORY_IMPORT_TIMEOUT_MS = 45_000;

/** Creates a Project from a GitHub or GitLab repository URL. */
export async function POST(request: Request) {
  return forwardCollaborationMutation(
    request,
    {
      commitOutcomeUnknown: true,
      method: "POST",
      path: "/api/v1/git/repository-imports",
      requireCsrf: true,
      withBody: true
    },
    AbortSignal.timeout(REPOSITORY_IMPORT_TIMEOUT_MS)
  );
}
