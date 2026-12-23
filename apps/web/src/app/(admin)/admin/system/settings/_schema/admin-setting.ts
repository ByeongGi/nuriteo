import { z } from "zod";

import type { AdminSettingConstraint, AdminSettingValue } from "@nuriteo/api-client";

import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

export function settingDraftSchema(constraint: AdminSettingConstraint, t: Pick<Messages, "admin"> = ko) {
  const copy = t.admin.settings.schema;
  const locale = t.admin.format.numberLocale;
  return z
    .object({
      draft: z.string(),
      unlimited: z.boolean()
    })
    .superRefine((input, ctx) => {
      if (constraint.kind === "enumeration" && !constraint.allowed.includes(input.draft)) {
        ctx.addIssue({ code: "custom", message: copy.chooseListed });
        return;
      }
      if (
        constraint.kind === "unsigned_integer" ||
        constraint.kind === "optional_unsigned_integer" ||
        constraint.kind === "retention_days"
      ) {
        if (
          (constraint.kind === "optional_unsigned_integer" || constraint.kind === "retention_days") &&
          input.unlimited
        )
          return;
        const value = Number(input.draft);
        if (!Number.isSafeInteger(value) || value < constraint.minimum || value > constraint.maximum) {
          ctx.addIssue({
            code: "custom",
            message: formatMessage(copy.integerRange, {
              maximum: constraint.maximum.toLocaleString(locale),
              minimum: constraint.minimum.toLocaleString(locale)
            })
          });
        }
        return;
      }
      if (constraint.kind !== "boolean" && constraint.kind !== "enumeration" && input.draft.length === 0) {
        ctx.addIssue({ code: "custom", message: copy.required });
      }
    })
    .transform((input): AdminSettingValue => {
      if (constraint.kind === "boolean") return input.draft === "true";
      if (constraint.kind === "enumeration") return input.draft;
      if ((constraint.kind === "optional_unsigned_integer" || constraint.kind === "retention_days") && input.unlimited)
        return null;
      if (
        constraint.kind === "unsigned_integer" ||
        constraint.kind === "optional_unsigned_integer" ||
        constraint.kind === "retention_days"
      )
        return Number(input.draft);
      return input.draft;
    });
}

export function parseSettingDraft(
  constraint: AdminSettingConstraint,
  draft: string,
  unlimited: boolean,
  t: Pick<Messages, "admin"> = ko
): AdminSettingValue {
  const copy = t.admin.settings.schema;
  const parsed = settingDraftSchema(constraint, t).safeParse({ draft, unlimited });
  if (!parsed.success) throw new TypeError(parsed.error.issues[0]?.message ?? copy.required);
  return parsed.data;
}
