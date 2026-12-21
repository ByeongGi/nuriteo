import { z } from "zod";

const projectSlugPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export type ProjectSource = "template" | "zip";

export const projectCreateSchema = z.object({
  name: z.string().min(1, "프로젝트 이름을 입력하세요.").max(200, "프로젝트 이름은 200자 이하여야 합니다."),
  slug: z.string()
    .min(1, "프로젝트 주소를 입력하세요.")
    .max(63, "프로젝트 주소는 63자 이하여야 합니다.")
    .regex(projectSlugPattern, "프로젝트 주소에는 영문 소문자, 숫자, 하이픈만 쓸 수 있습니다."),
  templateId: z.enum(["vite-react", "next-app", "vite-vue", "vite-svelte", "vite-vanilla", "node-express"], "시작 템플릿을 선택하세요.")
});
