"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { useRouter } from "next/navigation";
import { useDeferredValue, useMemo, useState } from "react";

import { memberNames } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-names.ts";
import {
  createTeamMemberAddSchema,
  createTeamMemberRoleSchema
} from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/members/_schema/team-member.ts";
import {
  teamErrorMessage,
  teamMemberEtag
} from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-error.ts";
import { teamRoleLabel } from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-role.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { addTeamMember, changeTeamMemberRole, removeTeamMember } from "@/services/teams/api.ts";

import type { FormEvent } from "react";
import type { OrganizationMember, Team, TeamMember } from "@nuriteo/api-client";

export function useTeamMemberManager({
  members,
  organizationId,
  organizationMembers,
  team
}: {
  readonly members: readonly TeamMember[];
  readonly organizationId: string;
  readonly organizationMembers: readonly OrganizationMember[];
  readonly team: Team;
}) {
  const mutation = useExclusiveMutation();
  const router = useRouter();
  const w = useMessages().workspacePages;
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const deferredQuery = useDeferredValue(query);
  const names = useMemo(() => memberNames(organizationMembers), [organizationMembers]);
  const [pendingRemoval, setPendingRemoval] = useState<TeamMember>();
  const availableMembers = organizationMembers.filter(
    (candidate) => !members.some((member) => member.userId === candidate.userId)
  );
  const visibleMembers = useMemo(() => {
    const normalized = deferredQuery.trim().toLocaleLowerCase("ko-KR");
    return normalized === ""
      ? members
      : members.filter((member) =>
          `${names.get(member.userId) ?? ""} ${teamRoleLabel(member.role, w)} ${member.userId}`
            .toLocaleLowerCase("ko-KR")
            .includes(normalized)
        );
  }, [deferredQuery, members, names]);

  async function run(action: () => Promise<void>, message: string) {
    await mutation.run(async () => {
      setError(undefined);
      setStatus(undefined);
      try {
        await action();
        setStatus(message);
        router.refresh();
      } catch (cause) {
        setError(teamErrorMessage(cause, w));
      }
    });
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const parsed = createTeamMemberAddSchema(w).safeParse({
      userId: String(data.get("userId") ?? ""),
      role: String(data.get("role") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? w.common.checkInput);
      return;
    }
    await run(async () => {
      await addTeamMember(
        createBrowserApiClient(),
        { organizationId, teamId: team.id, userId: parsed.data.userId, role: parsed.data.role },
        { csrfToken: readCsrfCredential() }
      );
    }, w.teams.members.added);
  }

  async function changeRole(member: TeamMember, role: string) {
    const parsed = createTeamMemberRoleSchema(w).safeParse({ role });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? w.common.checkInput);
      return;
    }
    if (member.role === parsed.data.role) return;
    await run(async () => {
      await changeTeamMemberRole(
        createBrowserApiClient(),
        {
          organizationId,
          teamId: team.id,
          userId: member.userId,
          etag: teamMemberEtag(member.version),
          role: parsed.data.role
        },
        { csrfToken: readCsrfCredential() }
      );
    }, w.teams.members.roleSaved);
  }

  async function remove() {
    const member = pendingRemoval;
    if (member === undefined) return;
    setPendingRemoval(undefined);
    await run(async () => {
      await removeTeamMember(
        createBrowserApiClient(),
        { organizationId, teamId: team.id, userId: member.userId, etag: teamMemberEtag(member.version) },
        { csrfToken: readCsrfCredential() }
      );
    }, w.teams.members.removed);
  }

  return {
    add,
    availableMembers,
    changeRole,
    error,
    isPending: mutation.isPending,
    names,
    pendingRemoval,
    query,
    remove,
    setPendingRemoval,
    setQuery,
    status,
    visibleMembers
  };
}
