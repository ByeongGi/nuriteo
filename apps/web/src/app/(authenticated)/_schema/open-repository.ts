import { z } from "zod";

import type { Messages } from "@/i18n/messages/index.ts";

export function createOpenRepositorySchema(t: Pick<Messages, "accountPages">) {
  const openInputError = t.accountPages.openRepository.errors.invalidInput;
  return z.object({
    slug: z
      .string(openInputError)
      .min(1, openInputError)
      .max(63, openInputError)
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u, openInputError),
    name: z.string(openInputError).trim().min(1, openInputError).max(200, openInputError)
  });
}
