import type { TeamMember } from "@nuriteo/api-client";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";

type TeamRoleMessages = Pick<WorkspacePagesMessages, "teams">;

export function teamRoleOptions(w: TeamRoleMessages) {
  return [
    { value: "member", label: w.teams.roles.member },
    { value: "maintainer", label: w.teams.roles.maintainer }
  ] as const;
}

export function teamRoleLabel(role: TeamMember["role"], w: TeamRoleMessages): string {
  return role === "maintainer" ? w.teams.roles.maintainer : w.teams.roles.member;
}
