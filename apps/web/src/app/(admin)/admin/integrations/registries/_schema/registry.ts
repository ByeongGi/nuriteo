import { z } from "zod";

import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

export function createRegistrySchemas(t: Pick<Messages, "admin"> = ko) {
  const message = t.admin.registries.invalid;
  const registryCreateSchema = z.object({
    displayName: z.string().min(1, message).max(200, message),
    baseUrl: z.string().max(2048, message).pipe(z.url(message)),
    token: z.string().min(1, message).max(4096, message)
  });
  const registryRenameSchema = z.object({
    displayName: z.string().min(1, message).max(200, message)
  });
  const registryTokenSchema = z.object({
    token: z.string().min(1, message).max(4096, message)
  });
  const registryScopeSchema = z.object({
    scope: z.string().min(1, message).max(65, message),
    connectionId: z.string().min(1, message)
  });
  return { registryCreateSchema, registryRenameSchema, registryTokenSchema, registryScopeSchema };
}
