import type { DirectProjectRole, OrganizationRole, ProjectRole } from "@nuriteo/api-client";

export const PROJECT_ROLE_OPTIONS = [
  { value: "read", label: "읽기" },
  { value: "write", label: "쓰기" },
  { value: "admin", label: "관리" }
] as const;

export const PROJECT_ROLE_HELP = "읽기는 보기만, 쓰기는 편집과 저장까지, 관리는 프로젝트 설정까지 할 수 있습니다.";

export interface OrganizationMemberOption {
  readonly userId: string;
  readonly displayName: string;
  readonly role: OrganizationRole;
}

export function roleValue(value: FormDataEntryValue | null): ProjectRole {
  return value === "admin" || value === "write" ? value : "read";
}

export function organizationMemberLabel(member: OrganizationMemberOption): string {
  return `${member.displayName} · 조직 ${organizationRoleLabel(member.role)}`;
}

export function createProjectRoleDirectory(
  members: readonly OrganizationMemberOption[],
  grants: readonly DirectProjectRole[]
) {
  const grantedUserIds = new Set(grants.map((grant) => grant.userId));
  const memberByUserId = new Map<string, OrganizationMemberOption>();
  const memberLabelCounts = new Map<string, number>();

  for (const member of members) {
    memberByUserId.set(member.userId, member);
    const label = organizationMemberLabel(member);
    memberLabelCounts.set(label, (memberLabelCounts.get(label) ?? 0) + 1);
  }

  const hasUniqueMemberLabel = (member: OrganizationMemberOption): boolean =>
    memberLabelCounts.get(organizationMemberLabel(member)) === 1;
  let hasAvailableMembers = false;
  let hasAmbiguousMembers = false;

  for (const member of members) {
    if (member.role === "owner") continue;
    const hasUniqueLabel = hasUniqueMemberLabel(member);
    if (!hasUniqueLabel) hasAmbiguousMembers = true;
    if (hasUniqueLabel && !grantedUserIds.has(member.userId)) hasAvailableMembers = true;
  }

  return {
    grantedUserIds,
    hasAmbiguousMembers,
    hasAvailableMembers,
    hasUniqueMemberLabel,
    memberByUserId
  };
}

export function directGrantMemberLabel(
  grant: DirectProjectRole,
  grantIndex: number,
  grants: readonly DirectProjectRole[],
  memberByUserId: ReadonlyMap<string, OrganizationMemberOption>,
  hasUniqueMemberLabel: (member: OrganizationMemberOption) => boolean
): string {
  const member = memberByUserId.get(grant.userId);
  if (member !== undefined && hasUniqueMemberLabel(member)) return organizationMemberLabel(member);
  const baseLabel = member === undefined
    ? "확인할 수 없는 조직 멤버"
    : `${organizationMemberLabel(member)} · 이름 중복`;
  const belongsToSameGroup = (candidate: DirectProjectRole): boolean => {
    const candidateMember = memberByUserId.get(candidate.userId);
    return member === undefined
      ? candidateMember === undefined
      : candidateMember !== undefined && organizationMemberLabel(candidateMember) === organizationMemberLabel(member);
  };
  const ordinal = grants.slice(0, grantIndex + 1).filter(belongsToSameGroup).length;
  const total = grants.filter(belongsToSameGroup).length;
  return `${baseLabel} · 역할 ${ordinal}/${total}`;
}

export function organizationRoleLabel(role: OrganizationRole): string {
  return role === "owner" ? "소유자" : "멤버";
}

export function projectRoleLabel(role: ProjectRole): string {
  if (role === "admin") return "관리";
  if (role === "write") return "쓰기";
  return "읽기";
}
