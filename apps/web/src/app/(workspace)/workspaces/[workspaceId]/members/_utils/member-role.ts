import type { OrganizationMember } from "@nuriteo/api-client";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

type RoleMessages = Pick<WorkspacePagesMessages, "roles">;

export function memberRoleOptions(w: RoleMessages) {
  return [
    { value: "member", label: w.roles.member },
    { value: "owner", label: w.roles.owner }
  ] as const;
}

export function memberRoleLabel(role: OrganizationMember["role"], w: RoleMessages): string {
  return role === "owner" ? w.roles.owner : w.roles.member;
}
