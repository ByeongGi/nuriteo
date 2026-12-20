import { z } from "zod";

const openInputError = "프로젝트 이름과 주소를 확인하고 다시 시도하세요.";

export const openRepositorySchema = z.object({
  slug: z.string(openInputError).min(1, openInputError).max(63, openInputError).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u, openInputError),
  name: z.string(openInputError).trim().min(1, openInputError).max(200, openInputError)
});
