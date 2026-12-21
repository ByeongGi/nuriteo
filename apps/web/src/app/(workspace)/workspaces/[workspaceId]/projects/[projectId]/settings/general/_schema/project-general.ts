import { z } from "zod";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

export function createProjectGeneralSchema(w: Pick<WorkspacePagesMessages, "project">) {
  const m = w.project.general;
  return z.object({
    name: z.string().min(1, m.nameRequired).max(200, m.nameTooLong)
  });
}
