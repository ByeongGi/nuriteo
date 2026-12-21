import { z } from "zod";

import type { Messages } from "@/i18n/messages/index.ts";

export const accessTokenScopes = [
  "project:read",
  "project:write",
  "project:publish",
  "project:manage",
  "git:read",
  "git:write"
] as const;

export const accessTokenScopePresets = {
  read: ["project:read", "git:read"],
  development: ["project:read", "project:write", "git:read", "git:write"],
  deployment: ["project:read", "project:write", "project:publish", "git:read", "git:write"],
  administration: accessTokenScopes
} as const;

export type AccessTokenScopePreset = keyof typeof accessTokenScopePresets | "custom";

export function createIssueAccessTokenSchema(t: Pick<Messages, "accountPages">) {
  const m = t.accountPages.tokens;
  const expiryMessage = m.expiryInvalid;
  const nameMessage = m.errors.invalidInput;
  return z.object({
    scopes: z.array(z.enum(accessTokenScopes)).min(1, m.scopesRequired),
    selectedExpiryDays: z.number(expiryMessage).int(expiryMessage).min(0, expiryMessage).max(365, expiryMessage),
    name: z.string().min(1, nameMessage).max(120, nameMessage)
  });
}
