import { z } from "zod";

import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

export function createActivationInvitationSchema(t: Pick<Messages, "admin"> = ko) {
  const { emailRequired, expirationRequired } = t.admin.invitations.schema;
  return z.object({
    email: z.string().max(320, emailRequired).pipe(z.email(emailRequired)),
    expiresInSeconds: z.union([
      z.literal(86400),
      z.literal(604800),
      z.literal(1209600),
      z.literal(2592000)
    ], { error: expirationRequired })
  });
}
