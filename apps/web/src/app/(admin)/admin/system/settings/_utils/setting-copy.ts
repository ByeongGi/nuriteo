import type { AdminPolicyImpact, AdminSetting, AdminSettingValue } from "@nuriteo/api-client";

import { formatBytes, formatCount, formatDuration } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

type SettingMessages = Pick<Messages, "admin">;

export type SettingUnit = keyof Messages["admin"]["settings"]["units"];

export interface SettingDescriptor {
  readonly description: string;
  readonly label: string;
  readonly unit?: SettingUnit;
}

const CATEGORY_ORDER = [
  "security",
  "identity",
  "token",
  "workspace",
  "project",
  "runtime",
  "object_storage",
  "notification",
  "audit",
  "smtp",
  "unsupported"
] as const;

export function settingCategories(
  t: SettingMessages = ko
): readonly { readonly label: string; readonly value: string }[] {
  return CATEGORY_ORDER.map((value) => ({ value, label: t.admin.settings.categories[value] }));
}

const UNITS: Readonly<Record<string, SettingUnit>> = {
  "audit.retention_days": "days",
  "invitations.default_expiry_hours": "hours",
  "notifications.general_retention_days": "days",
  "notifications.security_retention_days": "days",
  "object_storage.gc.batch_size": "count",
  "object_storage.gc.grace_period_hours": "hours",
  "object_storage.gc.interval_hours": "hours",
  "object_storage.multipart.browser_concurrency": "count",
  "object_storage.multipart.incomplete_cleanup_hours": "hours",
  "object_storage.multipart.part_size_bytes": "bytes",
  "object_storage.payload_max_bytes": "bytes",
  "object_storage.presign_download_expiry_minutes": "minutes",
  "object_storage.presign_upload_expiry_minutes": "minutes",
  "object_storage.single_put_max_bytes": "bytes",
  "projects.file_count_max": "count",
  "projects.path_depth_max": "levels",
  "projects.path_length_max_bytes": "bytes",
  "projects.single_file_max_bytes": "bytes",
  "projects.source_max_bytes": "bytes",
  "security.mfa_grace_period_days": "days",
  "security.reauthentication_window_minutes": "minutes",
  "sessions.absolute_timeout_minutes": "minutes",
  "sessions.idle_timeout_minutes": "minutes",
  "smtp.preflight_timeout_ms": "milliseconds",
  "tokens.default_expiry_days": "days",
  "tokens.maximum_expiry_days": "days",
  "workspace.organization_default_quota_bytes": "bytes",
  "workspace.personal_default_quota_bytes": "bytes",
  "workspace.quota_critical_percent": "percent",
  "workspace.quota_limit_percent": "percent",
  "workspace.quota_warning_percent": "percent"
};

function lookup<T>(table: object, key: string): T | undefined {
  return Object.hasOwn(table, key) ? (table as Readonly<Record<string, T>>)[key] : undefined;
}

export function settingCategory(setting: AdminSetting): string {
  if (setting.policyCategory !== null) return setting.policyCategory;
  return setting.key.startsWith("smtp.") ? "smtp" : "unsupported";
}

export function settingDescriptor(setting: AdminSetting, t: SettingMessages = ko): SettingDescriptor {
  const copy = lookup<{ readonly description: string; readonly label: string }>(
    t.admin.settings.descriptors,
    setting.key
  );
  if (copy === undefined) return { label: setting.key, description: t.admin.settings.undescribed };
  const unit = UNITS[setting.key];
  return unit === undefined ? copy : { ...copy, unit };
}

export function choiceLabel(value: string, t: SettingMessages = ko): string {
  return lookup<string>(t.admin.settings.choices, value) ?? value;
}

export function settingValueLabel(setting: AdminSetting, value: AdminSettingValue, t: SettingMessages = ko): string {
  if (value === null) return t.admin.settings.unlimited;
  if (typeof value === "boolean") return value ? t.admin.settings.on : t.admin.settings.off;
  if (typeof value === "string") return choiceLabel(value, t);
  const { unit } = settingDescriptor(setting, t);
  const readable = readableAmount(value, unit, t);
  if (readable !== undefined) return readable;
  if (setting.key === "smtp.port") return String(value);
  if (unit === undefined) return formatCount(value, t);
  return formatMessage(t.admin.settings.valueWithUnit, {
    unit: t.admin.settings.units[unit],
    value: formatCount(value, t)
  });
}

/** Large raw units are hard to judge, so 43200 minutes also reads as 30 days. */
export function readableAmount(
  value: number,
  unit: SettingDescriptor["unit"],
  t: SettingMessages = ko
): string | undefined {
  if (!Number.isSafeInteger(value) || value <= 0) return undefined;
  if (unit === "bytes" && value >= 1024) return formatBytes(value, t);
  if (unit === "minutes" && value >= 60 && value % 60 === 0) return formatDuration(value * 60, t);
  if (unit === "hours" && value >= 24 && value % 24 === 0) return formatDuration(value * 3_600, t);
  return undefined;
}

export function applyScopeLabel(scope: AdminPolicyImpact["applyScope"], t: SettingMessages = ko): string {
  return t.admin.settings.applyScopes[scope];
}

export function applyModeLabel(mode: AdminSetting["applyMode"], t: SettingMessages = ko): string {
  if (mode === "live") return t.admin.settings.applyModes.live;
  if (mode === "new_runtime") return t.admin.settings.applyModes.new_runtime;
  return t.admin.settings.applyModes.server_restart;
}
