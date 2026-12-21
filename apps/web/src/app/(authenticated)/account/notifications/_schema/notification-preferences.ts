import { z } from "zod";

import type { Messages } from "@/i18n/messages/index.ts";

export function createNotificationPreferencesSchema(t: Pick<Messages, "accountPages">) {
  const saveError = t.accountPages.notificationPreferences.saveFailed;
  return z.object({
    accountAccess: z.boolean(),
    collaboration: z.boolean(),
    operations: z.boolean(),
    version: z.number(saveError).int(saveError).positive(saveError)
  });
}
