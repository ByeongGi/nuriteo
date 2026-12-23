import { z } from "zod";

import type { Messages } from "@/i18n/messages/index.ts";

export function createWorkspaceCreateSchema(t: Pick<Messages, "accountPages">) {
  const m = t.accountPages.workspaceCreate;
  return z.object({
    slug: z
      .string()
      .min(1, m.slugRequired)
      .max(63, m.slugTooLong)
      .regex(/^[a-z0-9][a-z0-9-]*$/u, m.slugPattern),
    displayName: z.string().min(1, m.nameRequired).max(200, m.nameTooLong)
  });
}
