import { forwardProjectGitMutation } from "#src/lib/api/project-changes-bff.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request, context: { readonly params: Promise<{ projectId: string }> }) {
  return forwardProjectGitMutation(request, context, "/changes/revert", { commitOutcomeUnknown: true });
}
