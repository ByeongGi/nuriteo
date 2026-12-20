import { z } from "zod";

const duplicateInputError = "프로젝트 이름과 주소를 확인하고 다시 시도하세요.";

export const projectDuplicateSchema = z.object({
  slug: z.string(duplicateInputError).min(1, duplicateInputError).max(63, duplicateInputError).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u, duplicateInputError),
  name: z.string(duplicateInputError).trim().min(1, duplicateInputError).max(200, duplicateInputError)
});
