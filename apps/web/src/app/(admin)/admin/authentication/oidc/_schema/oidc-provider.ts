import { z } from "zod";

const message = "연결 정보가 맞지 않거나 서버에 연결할 수 없습니다. 발급자 주소, 클라이언트 ID와 비밀키, 등록한 리디렉션 주소를 확인하세요.";

export const oidcProviderCreateSchema = z.object({
  displayName: z.string().min(1, message).max(200, message),
  issuer: z.string().max(2048, message).pipe(z.url(message)),
  clientId: z.string().min(1, message).max(1024, message),
  clientSecret: z.string().min(1, message).max(4096, message)
});

export const oidcProviderUpdateSchema = z.object({
  displayName: z.string().min(1, message),
  clientId: z.string().min(1, message)
});

export const oidcProviderSecretSchema = z.object({
  clientSecret: z.string().min(1, message).max(4096, message)
});
