import { z } from "zod";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

const integer = (minimum: number, maximum: number, message: string) =>
  z.coerce.number().int(message).min(minimum, message).max(maximum, message);

/** The AI settings form, with its messages in the viewer's language. */
export function createAiSettingsSchema(t: Pick<Messages, "ai"> = ko) {
  const a = t.ai.admin;
  return z
    .object({
      enabled: z.boolean(),
      provider: z.enum(["anthropic", "openai_compatible"]),
      baseUrl: z.string().trim().max(2048, a.baseUrlTooLong),
      model: z.string().trim().max(200, a.modelTooLong),
      maxOutputTokens: integer(256, 64_000, a.maxOutputTokensRange),
      requestsPerHour: integer(1, 10_000, a.requestsPerHourRange),
      tokensPerDay: integer(1_000, 100_000_000, a.tokensPerDayRange),
      inlineCompletionEnabled: z.boolean(),
      apiKey: z.string().max(4096, a.apiKeyTooLong)
    })
    .superRefine((value, context) => {
      if (value.baseUrl.length > 0 && !/^https?:\/\/[^\s]+$/u.test(value.baseUrl)) {
        context.addIssue({ code: "custom", message: a.baseUrlScheme, path: ["baseUrl"] });
      }
      if (value.provider === "openai_compatible" && value.baseUrl.length === 0) {
        context.addIssue({ code: "custom", message: a.baseUrlRequired, path: ["baseUrl"] });
      }
      if (value.enabled && value.model.length === 0) {
        context.addIssue({ code: "custom", message: a.modelRequired, path: ["model"] });
      }
    });
}

export const aiSettingsSchema = createAiSettingsSchema();

export type AiSettingsForm = z.input<typeof aiSettingsSchema>;
