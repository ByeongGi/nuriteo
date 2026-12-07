import { z } from "zod";

export const workspaceCreateSchema = z.object({
  slug: z.string()
    .min(1, "워크스페이스 주소를 입력하세요.")
    .max(63, "워크스페이스 주소는 63자 이하여야 합니다.")
    .regex(/^[a-z0-9][a-z0-9-]*$/u, "워크스페이스 주소에는 영문 소문자, 숫자, 하이픈만 쓸 수 있습니다."),
  displayName: z.string().min(1, "워크스페이스 이름을 입력하세요.").max(200, "워크스페이스 이름은 200자 이하여야 합니다.")
});
