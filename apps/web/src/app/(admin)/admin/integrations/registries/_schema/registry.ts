import { z } from "zod";

const message = "연결 정보가 맞지 않거나 서버에 연결할 수 없습니다. 저장소 주소와 접근 토큰을 확인하고, 내부 인증서를 쓰는 서버라면 사설 인증서를 등록하세요.";

export const registryCreateSchema = z.object({
  displayName: z.string().min(1, message).max(200, message),
  baseUrl: z.string().max(2048, message).pipe(z.url(message)),
  token: z.string().min(1, message).max(4096, message)
});

export const registryRenameSchema = z.object({
  displayName: z.string().min(1, message).max(200, message)
});

export const registryTokenSchema = z.object({
  token: z.string().min(1, message).max(4096, message)
});

export const registryScopeSchema = z.object({
  scope: z.string().min(1, message).max(65, message),
  connectionId: z.string().min(1, message)
});
