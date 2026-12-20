import { isValidGitBranchName } from "@nuriteo/api-client";
import { z } from "zod";

const tokenMessage = "개인 액세스 토큰을 입력하세요.";

export const gitConnectSchema = z.object({
  providerId: z.string().min(1, "제공자를 선택하세요."),
  token: z.string().min(1, tokenMessage).max(61_440, "개인 액세스 토큰은 61440자 이하여야 합니다.")
});

export const gitRotateTokenSchema = z.object({
  token: z.string().min(1, tokenMessage).max(61_440, "개인 액세스 토큰은 61440자 이하여야 합니다.")
});

export const gitImportSchema = z.object({
  repositoryUrl: z.string().min(1, "HTTPS 저장소 URL을 입력하세요."),
  branch: z.string().min(1, "브랜치를 입력하세요.").max(255, "브랜치는 255자 이하여야 합니다.")
});

export const gitCommitSchema = z.object({
  commitMessage: z.string().min(1, "커밋 메시지를 입력하세요.").max(10_240, "커밋 메시지는 10240자 이하여야 합니다.")
});

const branchName = z
  .string()
  .trim()
  .min(1, "브랜치 이름을 입력하세요.")
  .refine(isValidGitBranchName, "브랜치 이름에는 공백, ~ ^ : ? * [ \\, “..” 를 쓸 수 없고 / 나 . 로 시작하거나 끝날 수 없습니다.");

export const gitCommitToBranchSchema = gitCommitSchema.extend({ branch: branchName });

export const gitCreateBranchSchema = z.object({ name: branchName, checkout: z.boolean() });

export const gitPullRequestSchema = z.object({
  title: z.string().trim().min(1, "제목을 입력하세요.").max(256, "제목은 256자 이하여야 합니다."),
  body: z.string().max(60_000, "설명은 60000자 이하여야 합니다."),
  targetBranch: branchName
});
