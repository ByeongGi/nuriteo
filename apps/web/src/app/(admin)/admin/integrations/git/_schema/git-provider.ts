import { z } from "zod";

const message = "처리하지 못했습니다. 서버 주소, API 주소, OAuth 정보와 접근 권한을 확인한 뒤 다시 시도하세요.";

const kindSchema = z.enum(["generic", "github", "github_enterprise", "gitlab", "gitlab_self_managed"], { error: message });

export const gitProviderCreateSchema = z.object({
  displayName: z.string().min(1, message).max(200, message),
  kind: kindSchema,
  host: z.string().min(1, message).max(253, message),
  port: z.number().int(message).min(1, message).max(65535, message),
  apiBaseUrl: z.string().max(2048, message).pipe(z.url(message)),
  oauthAuthorizationUrl: z.string().max(2048, message).nullable(),
  oauthTokenUrl: z.string().max(2048, message).nullable(),
  oauthClientId: z.string().max(1024, message).nullable(),
  allowsRead: z.boolean(),
  allowsWrite: z.boolean()
}).superRefine((value, ctx) => {
  if (value.kind === "generic") return;
  if (value.oauthClientId === null || value.oauthClientId.length === 0) {
    ctx.addIssue({ code: "custom", message });
  }
  if ((value.kind === "github_enterprise" || value.kind === "gitlab_self_managed") && (value.oauthAuthorizationUrl === null || value.oauthTokenUrl === null)) {
    ctx.addIssue({ code: "custom", message });
  }
});

export const gitProviderUpdateSchema = z.object({
  displayName: z.string().min(1, message).max(200, message),
  apiBaseUrl: z.string().max(2048, message),
  oauthAuthorizationUrl: z.string().max(2048, message).nullable(),
  oauthTokenUrl: z.string().max(2048, message).nullable(),
  oauthClientId: z.string().max(1024, message).nullable(),
  allowsRead: z.boolean(),
  allowsWrite: z.boolean()
});
