import { z } from "zod";

const integer = (minimum: number, maximum: number, message: string) =>
  z.coerce.number().int(message).min(minimum, message).max(maximum, message);

export const aiSettingsSchema = z.object({
  enabled: z.boolean(),
  provider: z.enum(["anthropic", "openai_compatible"]),
  baseUrl: z.string().trim().max(2048, "Base URL은 2048자 이하여야 합니다."),
  model: z.string().trim().max(200, "모델 이름은 200자 이하여야 합니다."),
  maxOutputTokens: integer(256, 64_000, "최대 출력 토큰은 256에서 64,000 사이여야 합니다."),
  requestsPerHour: integer(1, 10_000, "시간당 요청 수는 1에서 10,000 사이여야 합니다."),
  tokensPerDay: integer(1_000, 100_000_000, "일일 토큰은 1,000에서 100,000,000 사이여야 합니다."),
  inlineCompletionEnabled: z.boolean(),
  apiKey: z.string().max(4096, "API 키가 너무 깁니다.")
}).superRefine((value, context) => {
  if (value.baseUrl.length > 0 && !/^https?:\/\/[^\s]+$/u.test(value.baseUrl)) {
    context.addIssue({ code: "custom", message: "Base URL은 http:// 또는 https://로 시작해야 합니다.", path: ["baseUrl"] });
  }
  if (value.provider === "openai_compatible" && value.baseUrl.length === 0) {
    context.addIssue({ code: "custom", message: "OpenAI 호환 제공자는 Base URL이 필요합니다.", path: ["baseUrl"] });
  }
  if (value.enabled && value.model.length === 0) {
    context.addIssue({ code: "custom", message: "사용하려면 모델 이름을 입력하세요.", path: ["model"] });
  }
});

export type AiSettingsForm = z.input<typeof aiSettingsSchema>;
