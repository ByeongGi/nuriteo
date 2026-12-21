import { z } from "zod";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

export function createTeamCreateSchema(w: Pick<WorkspacePagesMessages, "teams">) {
  const m = w.teams.create;
  return z.object({
    slug: z.string().min(1, m.slugRequired).max(63, m.slugTooLong),
    displayName: z.string().min(1, m.nameRequired).max(200, m.nameTooLong)
  });
}
