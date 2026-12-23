import type { OrganizationMember } from "@nuriteo/api-client";

/** Display names are not unique, so people who share one get the end of their account ID. */
export function memberNames(members: readonly OrganizationMember[]): ReadonlyMap<string, string> {
  const counts = new Map<string, number>();
  for (const member of members) counts.set(member.displayName, (counts.get(member.displayName) ?? 0) + 1);
  return new Map(
    members.map((member) => [
      member.userId,
      counts.get(member.displayName) === 1 ? member.displayName : `${member.displayName} (${member.userId.slice(-6)})`
    ])
  );
}
