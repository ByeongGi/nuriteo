import { z } from "zod";

export const projectRoleGrantSchema = z.object({
  userId: z.string().min(1, "멤버를 선택하세요."),
  role: z.enum(["read", "write", "admin"], "프로젝트 권한을 선택하세요.")
});
