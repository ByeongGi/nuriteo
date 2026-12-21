import { z } from "zod";

import type { Messages } from "@/i18n/messages/index.ts";

export function createInvitationTokenSchema(t: Pick<Messages, "accountPages">) {
  return z.object({
    token: z.string().trim().min(1, t.accountPages.invitation.invalidToken)
  });
}
