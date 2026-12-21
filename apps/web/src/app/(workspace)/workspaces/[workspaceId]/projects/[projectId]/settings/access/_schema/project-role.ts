import { z } from "zod";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

export function createProjectRoleGrantSchema(w: Pick<WorkspacePagesMessages, "project">) {
  return z.object({
    userId: z.string().min(1, w.project.access.memberRequired),
    role: z.enum(["read", "write", "admin"], w.project.access.roleRequired)
  });
}
