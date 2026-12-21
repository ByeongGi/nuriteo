import { z } from "zod";

import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

export function createMfaPolicyDraftSchema(t: Pick<Messages, "admin"> = ko) {
  const policyMessage = t.admin.mfaPolicy.schema.policyInvalid;
  return z.object({
    mode: z.enum(["off", "administrators", "all_local_users"], { error: policyMessage }),
    gracePeriodDays: z.number().int(policyMessage).min(0, policyMessage).max(30, policyMessage)
  });
}

export function createMfaResetSearchSchema(t: Pick<Messages, "admin"> = ko) {
  const queryMessage = t.admin.mfaPolicy.schema.queryInvalid;
  return z.object({
    query: z.string().min(2, queryMessage).max(200, queryMessage)
  });
}
