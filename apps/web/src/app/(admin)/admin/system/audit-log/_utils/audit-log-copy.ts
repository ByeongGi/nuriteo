import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

type AuditLogMessages = Pick<Messages, "admin">;

function lookup(table: object, key: string): string | undefined {
  return Object.hasOwn(table, key) ? (table as Readonly<Record<string, string>>)[key] : undefined;
}

export function auditActionLabel(actionCode: string, t: AuditLogMessages = ko): string {
  return (
    lookup(t.admin.auditLog.actions, actionCode) ?? formatMessage(t.admin.auditLog.otherAction, { code: actionCode })
  );
}

export function auditTargetLabel(targetType: string, t: AuditLogMessages = ko): string {
  return (
    lookup(t.admin.auditLog.targets, targetType) ?? formatMessage(t.admin.auditLog.otherTarget, { type: targetType })
  );
}

export function auditResultLabel(result: string, t: AuditLogMessages = ko): string {
  return lookup(t.admin.auditLog.results, result) ?? result;
}

/** Some events carry a user ID without a name; calling those "system" would hide that a person acted. */
export function unnamedActorLabel(actorId: string, t: AuditLogMessages = ko): string {
  if (actorId === "activation") return t.admin.auditLog.invitee;
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(actorId)
    ? t.admin.auditLog.unnamedUser
    : t.admin.auditLog.system;
}
