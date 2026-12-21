import { z } from "zod";

import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

function ranged(min: number, max: number, message: string) {
  return z.number().int(message).min(min, message).max(max, message);
}

function retention(max: number, message: string) {
  return ranged(0, max, message).nullable();
}

export function createBackupPolicySchema(t: Pick<Messages, "admin"> = ko) {
  const message = t.admin.backups.invalidPolicy;
  return z.object({
    enabled: z.boolean(),
    intervalHours: ranged(1, 168, message),
    scheduleTime: z.string().min(1, message),
    scheduleTimezone: z.string().min(1, message),
    dailyRetention: retention(365, message),
    weeklyRetention: retention(104, message),
    monthlyRetention: retention(120, message),
    failedRetentionDays: ranged(1, 90, message),
    multipartCleanupHours: ranged(1, 168, message),
    warningAfterHours: ranged(1, 720, message),
    criticalAfterFailures: ranged(1, 100, message),
    drillFrequency: z.enum(["off", "weekly", "monthly", "quarterly"], { error: message }),
    drillTime: z.string().min(1, message),
    drillTimezone: z.string().min(1, message)
  });
}
