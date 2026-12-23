import { ApiError } from "@/services/http/api.ts";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

export function teamErrorMessage(cause: unknown, w: Pick<WorkspacePagesMessages, "teams">): string {
  const errors = w.teams.errors;
  if (cause instanceof ApiError) {
    if (cause.status === 403) return errors.forbidden;
    if (cause.status === 412 || cause.status === 428 || cause.code === "COMMIT_OUTCOME_UNKNOWN") return errors.stale;
    if (cause.status === 409) return errors.conflict;
    if (cause.status === 400 || cause.status === 422) return errors.invalid;
  }
  return errors.generic;
}

export function teamMemberEtag(version: number): string {
  return `"team-member-v${version}"`;
}
export function teamProjectRoleEtag(version: number): string {
  return `"team-project-role-v${version}"`;
}
