import { z } from "zod";

import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

export function createIntegrationCaPemSchema(t: Pick<Messages, "admin"> = ko) {
  const message = t.admin.integrations.ca.rejected;
  return z.object({
    pem: z.string().min(1, message).max(1_048_576, message)
  });
}
