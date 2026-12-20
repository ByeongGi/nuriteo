import { forwardProjectChangeRead } from "#src/lib/api/project-changes-bff.ts";

export const dynamic = "force-dynamic";

export function GET(request: Request, context: { readonly params: Promise<{ projectId: string }> }) {
  return forwardProjectChangeRead(request, context, "/history/compare/file", ["from", "to", "path"]);
}
