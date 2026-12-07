import { z } from "zod";

export const workspaceNameSchema = z.object({
  displayName: z.string().min(1, "워크스페이스 이름을 입력하세요.").max(200, "워크스페이스 이름은 200자 이하여야 합니다.")
});
