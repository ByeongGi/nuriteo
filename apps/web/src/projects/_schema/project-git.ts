import { isValidGitBranchName } from "@nuriteo/api-client";
import { z } from "zod";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

/** The Git panel's form schemas, with their messages in the viewer's language. */
export function gitSchemas(t: Pick<Messages, "projectPanels"> = ko) {
  const g = t.projectPanels.git;
  const token = z.string().min(1, g.schemaToken).max(61_440, g.schemaTokenTooLong);
  const commit = z.object({
    commitMessage: z.string().min(1, g.schemaCommitMessage).max(10_240, g.schemaCommitMessageTooLong)
  });
  const branchName = z
    .string()
    .trim()
    .min(1, g.schemaBranchName)
    .refine(isValidGitBranchName, g.schemaBranchNameInvalid);
  return {
    gitConnectSchema: z.object({
      providerId: z.string().min(1, g.schemaProvider),
      token
    }),
    gitRotateTokenSchema: z.object({ token }),
    gitImportSchema: z.object({
      repositoryUrl: z.string().min(1, g.schemaRepositoryUrl),
      branch: z.string().min(1, g.schemaBranch).max(255, g.schemaBranchTooLong)
    }),
    gitCommitSchema: commit,
    gitCommitToBranchSchema: commit.extend({ branch: branchName }),
    gitCreateBranchSchema: z.object({ name: branchName, checkout: z.boolean() }),
    gitPullRequestSchema: z.object({
      title: z.string().trim().min(1, g.schemaTitle).max(256, g.schemaTitleTooLong),
      body: z.string().max(60_000, g.schemaBodyTooLong),
      targetBranch: branchName
    })
  };
}

export const {
  gitCommitSchema,
  gitCommitToBranchSchema,
  gitConnectSchema,
  gitCreateBranchSchema,
  gitImportSchema,
  gitPullRequestSchema,
  gitRotateTokenSchema
} = gitSchemas();

