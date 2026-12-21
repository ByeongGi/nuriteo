import { z } from "zod";

import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

export function createOidcProviderSchemas(t: Pick<Messages, "admin"> = ko) {
  const message = t.admin.oidcProviders.invalid;
  const oidcProviderCreateSchema = z.object({
    displayName: z.string().min(1, message).max(200, message),
    issuer: z.string().max(2048, message).pipe(z.url(message)),
    clientId: z.string().min(1, message).max(1024, message),
    clientSecret: z.string().min(1, message).max(4096, message)
  });

  const oidcProviderUpdateSchema = z.object({
    displayName: z.string().min(1, message),
    clientId: z.string().min(1, message)
  });

  const oidcProviderSecretSchema = z.object({
    clientSecret: z.string().min(1, message).max(4096, message)
  });
  return { oidcProviderCreateSchema, oidcProviderUpdateSchema, oidcProviderSecretSchema };
}
