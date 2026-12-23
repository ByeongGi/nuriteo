import type { DirectProjectRole, OrganizationRole, ProjectRole } from "@nuriteo/api-client";

import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

const PROJECT_ROLES = ["read", "write", "admin"] as const;

export function projectRoleOptions(
  t: Pick<Messages, "projectPanels"> = ko
): readonly { readonly value: ProjectRole; readonly label: string }[] {
  return PROJECT_ROLES.map((value) => ({ value, label: t.projectPanels.roles[value] }));
}

export function projectRoleHelp(t: Pick<Messages, "projectPanels"> = ko): string {
  return t.projectPanels.roles.help;
}

/** Korean defaults; screens that know the viewer's language call `projectRoleOptions(t)` and `projectRoleHelp(t)`. */
export const PROJECT_ROLE_OPTIONS = projectRoleOptions();

export const PROJECT_ROLE_HELP = projectRoleHelp();

export interface OrganizationMemberOption {
  readonly userId: string;
  readonly displayName: string;
  readonly role: OrganizationRole;
}

export function roleValue(value: FormDataEntryValue | null): ProjectRole {
  return value === "admin" || value === "write" ? value : "read";
}

export function organizationMemberLabel(
  member: OrganizationMemberOption,
  t: Pick<Messages, "projectPanels"> = ko
): string {
  return formatMessage(t.projectPanels.roles.memberLabel, {
    name: member.displayName,
    role: organizationRoleLabel(member.role, t)
  });
}

export function createProjectRoleDirectory(
  members: readonly OrganizationMemberOption[],
  grants: readonly DirectProjectRole[],
  t: Pick<Messages, "projectPanels"> = ko
) {
  const grantedUserIds = new Set(grants.map((grant) => grant.userId));
  const memberByUserId = new Map<string, OrganizationMemberOption>();
  const memberLabelCounts = new Map<string, number>();

  for (const member of members) {
    memberByUserId.set(member.userId, member);
    const label = organizationMemberLabel(member, t);
    memberLabelCounts.set(label, (memberLabelCounts.get(label) ?? 0) + 1);
  }

  const hasUniqueMemberLabel = (member: OrganizationMemberOption): boolean =>
    memberLabelCounts.get(organizationMemberLabel(member, t)) === 1;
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
  hasUniqueMemberLabel: (member: OrganizationMemberOption) => boolean,
  t: Pick<Messages, "projectPanels"> = ko
): string {
  const r = t.projectPanels.roles;
  const member = memberByUserId.get(grant.userId);
  if (member !== undefined && hasUniqueMemberLabel(member)) return organizationMemberLabel(member, t);
  const baseLabel =
    member === undefined
      ? r.unknownMember
      : formatMessage(r.duplicateName, { label: organizationMemberLabel(member, t) });
  const belongsToSameGroup = (candidate: DirectProjectRole): boolean => {
    const candidateMember = memberByUserId.get(candidate.userId);
    return member === undefined
      ? candidateMember === undefined
      : candidateMember !== undefined && organizationMemberLabel(candidateMember) === organizationMemberLabel(member);
  };
  const ordinal = grants.slice(0, grantIndex + 1).filter(belongsToSameGroup).length;
  const total = grants.filter(belongsToSameGroup).length;
  return formatMessage(r.ordinal, { label: baseLabel, ordinal, total });
}

export function organizationRoleLabel(role: OrganizationRole, t: Pick<Messages, "projectPanels"> = ko): string {
  return role === "owner" ? t.projectPanels.roles.owner : t.projectPanels.roles.member;
}

export function projectRoleLabel(role: ProjectRole, t: Pick<Messages, "projectPanels"> = ko): string {
  return t.projectPanels.roles[role];
}
