import { z } from "zod";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

function projectRole(w: Pick<WorkspacePagesMessages, "teams">) {
  return z.preprocess(
    (value) => (value == null || value === "" ? "read" : value),
    z.enum(["read", "write", "admin"], w.teams.projects.selectProjectRole)
  );
}

export function createTeamProjectAddSchema(w: Pick<WorkspacePagesMessages, "teams">) {
  return z.object({
    projectId: z.string().min(1, w.teams.projects.projectRequired),
    role: projectRole(w)
  });
}

export function createTeamProjectRoleSchema(w: Pick<WorkspacePagesMessages, "teams">) {
  return z.object({ role: projectRole(w) });
}
