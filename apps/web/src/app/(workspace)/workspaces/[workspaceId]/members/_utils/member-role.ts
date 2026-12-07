import type { OrganizationMember } from "@nuriteo/api-client";

export const MEMBER_ROLE_OPTIONS = [
  { value: "member", label: "멤버" },
  { value: "owner", label: "소유자" }
] as const;

export const MEMBER_ROLE_HELP = "멤버는 허용된 프로젝트에서 일합니다. 소유자는 모든 프로젝트와 멤버, 팀을 관리합니다.";

export function memberRoleLabel(role: OrganizationMember["role"]): string {
  return role === "owner" ? "소유자" : "멤버";
}
