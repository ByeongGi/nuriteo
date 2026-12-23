import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";
import { ApiError } from "@/services/http/api.ts";

import type { ProjectOwner } from "@nuriteo/api-client";

/** Where a copy comes from: a Project the viewer can read, or a read-only share link. */
export type DuplicateSource =
  | { readonly kind: "project"; readonly owner: ProjectOwner; readonly projectId: string }
  | { readonly kind: "share-link"; readonly token: string };

const SLUG_SUFFIX = "-copy";
const MAX_SLUG_BASE = 63 - SLUG_SUFFIX.length;

export function suggestedDuplicateName(name: string, t: Pick<Messages, "projectPanels"> = ko): string {
  const suggestion = formatMessage(t.projectPanels.duplicate.suggestedName, { name });
  return [...suggestion].length > 200 ? name : suggestion;
}

export function suggestedDuplicateSlug(source: string): string {
  const normalized = source
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, MAX_SLUG_BASE)
    .replace(/-+$/gu, "");
  return normalized === "" ? "project-copy" : `${normalized}${SLUG_SUFFIX}`;
}

/** The BFF accepts 16-128 characters from [A-Za-z0-9._-]. */
export function duplicateIdempotencyKey(): string {
  return `project-duplicate-${crypto.randomUUID()}`;
}

export function studioHref(storageScopeId: string, projectId: string): string {
  return `/workspaces/${encodeURIComponent(storageScopeId)}/projects/${encodeURIComponent(projectId)}/studio`;
}

/** One sentence per failure the duplicate endpoints document. */
export function duplicateError(
  error: unknown,
  source: DuplicateSource,
  t: Pick<Messages, "projectPanels"> = ko
): string {
  const d = t.projectPanels.duplicate;
  if (error instanceof ApiError) {
    if (error.code === "COMMIT_OUTCOME_UNKNOWN") return d.errorOutcomeUnknown;
    if (error.status === 401) return d.errorSession;
    if (error.status === 403) return d.errorForbidden;
    if (error.status === 404) return source.kind === "share-link" ? d.errorShareLinkGone : d.errorSourceGone;
    if (error.status === 409) return d.errorSlugTaken;
    if (error.status === 413 || error.code === "QUOTA_EXCEEDED") return d.errorQuota;
    if (error.status === 400 || error.status === 422) return d.errorInvalid;
  }
  return d.errorGeneric;
}
