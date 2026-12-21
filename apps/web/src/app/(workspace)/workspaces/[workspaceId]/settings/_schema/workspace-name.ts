import { z } from "zod";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

export function createWorkspaceNameSchema(w: Pick<WorkspacePagesMessages, "workspaceSettings">) {
  const m = w.workspaceSettings;
  return z.object({
    displayName: z.string().min(1, m.nameRequired).max(200, m.nameTooLong)
  });
}
