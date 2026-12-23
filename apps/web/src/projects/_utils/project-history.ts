import type { ProjectTreeReference, ProjectVersion, RecoveryCheckpoint } from "@nuriteo/api-client";

import {
  ApiError,
  ApiInvalidResponseError,
  ApiResponseTooLargeError,
  ApiTimeoutError,
  ApiTransportError
} from "@/services/http/api.ts";
import { formatMessage } from "#src/i18n/format.ts";
import type { Locale } from "#src/i18n/locale.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export const VERSION_PAGE_SIZE = 20;

const TIMESTAMP_LOCALES: Readonly<Record<Locale, string>> = { en: "en-US", ko: "ko-KR" };

export function historyLoadedStatus(
  versionCount: number,
  recoveryCount: number,
  t: Pick<Messages, "projectPanels"> = ko
): string {
  return formatMessage(t.projectPanels.history.loadedStatus, { recovery: recoveryCount, versions: versionCount });
}

export function appendUniqueVersions(
  first: readonly ProjectVersion[],
  second: readonly ProjectVersion[]
): readonly ProjectVersion[] {
  const seen = new Set<string>();
  return [...first, ...second].filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)));
}

export function sortRecoveryCheckpoints(items: readonly RecoveryCheckpoint[]): readonly RecoveryCheckpoint[] {
  return [...items].sort((left, right) => {
    const instantOrder = Date.parse(right.createdAt) - Date.parse(left.createdAt);
    return instantOrder || right.id.localeCompare(left.id);
  });
}

export function idempotencyKey(action: string): string {
  return `history-${action}-${globalThis.crypto.randomUUID()}`;
}

export function staleProject(cause: unknown): boolean {
  return cause instanceof ApiError && (cause.status === 412 || cause.status === 428);
}

export function outcomeMayBeUnknown(cause: unknown): boolean {
  return (
    cause instanceof ApiTimeoutError ||
    cause instanceof ApiTransportError ||
    cause instanceof ApiInvalidResponseError ||
    cause instanceof ApiResponseTooLargeError ||
    (cause instanceof ApiError && (cause.code === "COMMIT_OUTCOME_UNKNOWN" || cause.code === "RECONCILIATION_REQUIRED"))
  );
}

const FAILURE_KEYS = { create: "failureCreate", read: "failureRead", restore: "failureRestore" } as const;

export function historyFailureMessage(
  cause: unknown,
  action: "create" | "read" | "restore",
  t: Pick<Messages, "projectPanels"> = ko
): string {
  const h = t.projectPanels.history;
  if (cause instanceof ApiError) {
    if (cause.status === 412 || cause.status === 428) return h.failureStale;
    if (cause.status === 403) return h.failureForbidden;
    if (cause.code === "COMMIT_OUTCOME_UNKNOWN" || cause.code === "RECONCILIATION_REQUIRED")
      return h.failureOutcomeUnknown;
  }
  return h[FAILURE_KEYS[action]];
}

export function formatTimestamp(value: string, locale: Locale = "ko"): string {
  return new Intl.DateTimeFormat(TIMESTAMP_LOCALES[locale], {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Seoul"
  }).format(new Date(value));
}

export function formatBytes(value: number): string {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(1)} KiB`;
  return `${(value / 1_048_576).toFixed(1)} MiB`;
}

/** Form value for a saved tree: `current`, `version:<id>` or `recovery:<id>`. */
export function treeReferenceValue(reference: ProjectTreeReference): string {
  return reference.kind === "current" ? "current" : `${reference.kind}:${reference.id}`;
}

export function parseTreeReferenceValue(value: string): ProjectTreeReference | undefined {
  if (value === "current") return { kind: "current" };
  const [kind, id] = value.split(":", 2);
  if ((kind === "version" || kind === "recovery") && id !== undefined && id.length > 0) return { kind, id };
  return undefined;
}
