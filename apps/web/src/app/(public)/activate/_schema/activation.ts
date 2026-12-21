import { z } from "zod";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

export function createActivationSchema(t: Pick<Messages, "publicPages"> = ko) {
  const m = t.publicPages.activate;
  return z.object({
    token: z.string().trim().min(1, m.tokenMissing),
    email: z.string().trim().max(320).pipe(z.email(m.emailRequired)),
    displayName: z.string().trim().min(1, m.displayNameRequired).max(200),
    password: z.string().min(1, m.passwordRequired)
  });
}

export type ActivationValues = z.infer<ReturnType<typeof createActivationSchema>>;
