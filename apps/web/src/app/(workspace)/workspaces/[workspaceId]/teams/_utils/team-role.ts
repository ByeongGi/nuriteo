import type { TeamMember } from "@nuriteo/api-client";

export const TEAM_ROLE_OPTIONS = [
  { value: "member", label: "팀원" },
  { value: "maintainer", label: "팀 관리자" }
] as const;

export function teamRoleLabel(role: TeamMember["role"]): string {
  return role === "maintainer" ? "팀 관리자" : "팀원";
}
