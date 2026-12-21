import { z } from "zod";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

export function createMemberInviteSchema(w: Pick<WorkspacePagesMessages, "invite" | "roles">) {
  const inviteRole = z.enum(["member", "owner"], w.roles.selectRole);
  return z.object({
    email: z.string().min(1, w.invite.emailRequired),
    role: z.preprocess(
      (value) => value == null || value === "" ? "member" : value,
      inviteRole
    )
  });
}
