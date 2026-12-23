import { z } from "zod";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

export function createForkExampleSchema(t: Pick<Messages, "publicPages"> = ko) {
  const forkInputError = t.publicPages.examples.forkInputError;
  return z.object({
    slug: z
      .string(forkInputError)
      .min(1, forkInputError)
      .max(63, forkInputError)
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u, forkInputError),
    name: z.string(forkInputError).min(1, forkInputError).max(200, forkInputError)
  });
}
