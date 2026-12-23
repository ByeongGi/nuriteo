import { z } from "zod";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export function duplicateSchema(t: Pick<Messages, "projectPanels"> = ko) {
  const duplicateInputError = t.projectPanels.duplicate.errorInvalid;
  return z.object({
    slug: z
      .string(duplicateInputError)
      .min(1, duplicateInputError)
      .max(63, duplicateInputError)
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u, duplicateInputError),
    name: z.string(duplicateInputError).trim().min(1, duplicateInputError).max(200, duplicateInputError)
  });
}

export const projectDuplicateSchema = duplicateSchema();
