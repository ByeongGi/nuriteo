"use client";

import { ApiError } from "@nuriteo/api-client";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";
import { isCanonicalCsrfCredential } from "#src/lib/api/csrf-credential.ts";

const CSRF_NAMES = ["__Host-nuriteo_csrf", "nuriteo_dev_csrf"] as const;

export type CollaborationOperation =
  | "activation-invitation-issue"
  | "activation-invitation-terminal"
  | "organization-create"
  | "organization-invitation-issue"
  | "organization-invitation-terminal"
  | "organization-member"
  | "organization-profile"
  | "project-create"
  | "project-delete"
  | "project-lifecycle"
  | "project-profile"
  | "project-role";

export interface ProjectFailure {
  readonly message: string;
  readonly reconcile: boolean;
}

export function readCsrfCredential(): string {
  for (const pair of document.cookie.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 1) continue;
    const name = pair.slice(0, separator).trim();
    if (!CSRF_NAMES.includes(name as (typeof CSRF_NAMES)[number])) continue;
    const value = pair.slice(separator + 1);
    if (isCanonicalCsrfCredential(value)) return value;
  }
  throw new Error(ko.projectPanels.security.csrfMissing);
}

export function collaborationError(
  error: unknown,
  operation: CollaborationOperation,
  t: Pick<Messages, "projectPanels"> = ko
): string {
  const m = t.projectPanels.security;
  if (error instanceof ApiError) {
    if (error.code === "REAUTHENTICATION_REQUIRED") return m.reauthenticate;
    if (error.status === 403) return m.forbidden;
    if (error.status === 412 || error.status === 428) return m.organizationChanged;
    const terminalValidation = error.status === 422 && error.fieldErrors.some(
      (field) => field.path === "invitation" || field.path === "token"
    );
    if (
      (operation === "activation-invitation-terminal" ||
        operation === "organization-invitation-terminal") &&
      (error.status === 409 || error.status === 410 || terminalValidation)
    ) {
      return m.invitationUnavailable;
    }
    if (operation === "organization-create" && error.status === 409) {
      return m.organizationSlugTaken;
    }
    if (operation === "organization-member" && error.status === 409) {
      return m.lastOwner;
    }
    if (
      operation === "organization-invitation-issue" &&
      (error.status === 404 || error.status === 409)
    ) {
      return m.invitationCannotIssue;
    }
    if (error.status === 400 || error.status === 422) return m.invalidInput;
  }
  return m.generic;
}

export function projectError(error: unknown, operation: CollaborationOperation, t: Pick<Messages, "projectPanels"> = ko): ProjectFailure {
  const m = t.projectPanels.security;
  if (error instanceof ApiError) {
    if (error.code === "REAUTHENTICATION_REQUIRED") return { message: m.reauthenticate, reconcile: false };
    if (error.code === "COMMIT_OUTCOME_UNKNOWN") return { message: m.outcomeUnknown, reconcile: true };
    if (error.status === 412 || error.status === 428) return { message: m.projectChanged, reconcile: true };
    if (error.status === 403) return { message: m.forbidden, reconcile: false };
    if (operation === "project-create" && error.status === 409) {
      return { message: m.projectSlugTaken, reconcile: false };
    }
    if ((operation === "project-lifecycle" || operation === "project-delete") && error.status === 409) {
      return { message: m.projectStateConflict, reconcile: true };
    }
    if (error.status === 400 || error.status === 422) return { message: m.invalidInput, reconcile: false };
  }
  return { message: m.generic, reconcile: false };
}
