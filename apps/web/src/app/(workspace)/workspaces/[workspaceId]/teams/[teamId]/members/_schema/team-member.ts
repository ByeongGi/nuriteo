import { z } from "zod";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

function teamRole(w: Pick<WorkspacePagesMessages, "teams">) {
  return z.preprocess(
    (value) => (value == null || value === "" ? "member" : value),
    z.enum(["member", "maintainer"], w.teams.members.selectTeamRole)
  );
}

export function createTeamMemberAddSchema(w: Pick<WorkspacePagesMessages, "teams">) {
  return z.object({
    userId: z.string().min(1, w.teams.members.selectWorkspaceMember),
    role: teamRole(w)
  });
}

export function createTeamMemberRoleSchema(w: Pick<WorkspacePagesMessages, "teams">) {
  return z.object({ role: teamRole(w) });
}
