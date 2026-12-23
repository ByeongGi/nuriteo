import type { AdminUpdateBlocker } from "#src/app/(admin)/admin/system/updates/_utils/update-model.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

type UpdateMessages = Pick<Messages, "admin">;

function lookup<T>(table: object, key: string): T | undefined {
  return Object.hasOwn(table, key) ? (table as Readonly<Record<string, T>>)[key] : undefined;
}

export function updateValueLabel(value: string, t: UpdateMessages = ko): string {
  return lookup<string>(t.admin.updates.values, value) ?? value;
}

export function blockerCopy(
  blocker: AdminUpdateBlocker,
  t: UpdateMessages = ko
): { readonly action: string; readonly title: string } {
  return (
    lookup<{ readonly action: string; readonly title: string }>(t.admin.updates.blockers, blocker.code) ?? {
      title: blocker.summary,
      action: blocker.operatorAction
    }
  );
}
