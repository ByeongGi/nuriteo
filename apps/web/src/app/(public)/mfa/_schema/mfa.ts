import { z } from "zod";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

type SchemaMessages = Pick<Messages, "publicPages">;

export function createMfaEnrollmentCodeSchema(t: SchemaMessages = ko) {
  const codeMismatch = t.publicPages.mfa.codeMismatch;
  return z.object({
    code: z.string(codeMismatch).regex(/^[0-9]{6}$/u, codeMismatch)
  });
}

export function createMfaChallengeCodeSchema(t: SchemaMessages = ko) {
  const codeMismatch = t.publicPages.mfa.codeMismatch;
  return z.object({
    code: z.string(codeMismatch).min(6, codeMismatch).max(128, codeMismatch)
  });
}

export function createMfaRecoveryCodeSchema(t: SchemaMessages = ko) {
  const codeMismatch = t.publicPages.mfa.codeMismatch;
  return z.object({
    code: z.string(codeMismatch).min(6, codeMismatch).max(128, codeMismatch)
  });
}
