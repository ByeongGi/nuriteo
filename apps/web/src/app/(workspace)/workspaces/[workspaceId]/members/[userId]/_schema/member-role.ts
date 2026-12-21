import { z } from "zod";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

export function createMemberRoleSchema(w: Pick<WorkspacePagesMessages, "roles">) {
  return z.object({
    role: z.enum(["member", "owner"], w.roles.selectRole)
  });
}
