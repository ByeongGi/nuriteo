"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { useRouter } from "next/navigation";
import { useDeferredValue, useMemo, useState } from "react";

import {
  createTeamProjectAddSchema,
  createTeamProjectRoleSchema
} from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/projects/_schema/team-project.ts";
import {
  teamErrorMessage,
  teamProjectRoleEtag
} from "@/app/(workspace)/workspaces/[workspaceId]/teams/_utils/team-error.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { addTeamProjectRole, changeTeamProjectRole, removeTeamProjectRole } from "@/services/teams/api.ts";

import type { FormEvent } from "react";
import type { Project, Team, TeamProjectRole } from "@nuriteo/api-client";

export function useTeamProjectManager({
  grants,
  organizationId,
  projects,
  team
}: {
  readonly grants: readonly TeamProjectRole[];
  readonly organizationId: string;
  readonly projects: readonly Project[];
  readonly team: Team;
}) {
  const mutation = useExclusiveMutation();
  const router = useRouter();
  const w = useMessages().workspacePages;
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const deferredQuery = useDeferredValue(query);
  const [pendingRemoval, setPendingRemoval] = useState<TeamProjectRole>();
  const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project] as const)), [projects]);
  const availableProjects = projects.filter((project) => !grants.some((grant) => grant.projectId === project.id));
  const visibleGrants = useMemo(() => {
    const normalized = deferredQuery.trim().toLocaleLowerCase("ko-KR");
    if (normalized === "") return grants;
    return grants.filter((grant) => {
      const project = projectById.get(grant.projectId);
      return `${project?.name ?? ""} ${project?.slug ?? ""} ${grant.role}`
        .toLocaleLowerCase("ko-KR")
        .includes(normalized);
    });
  }, [deferredQuery, grants, projectById]);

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
    const parsed = createTeamProjectAddSchema(w).safeParse({
      projectId: String(data.get("projectId") ?? ""),
      role: String(data.get("role") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? w.common.checkInput);
      return;
    }
    await run(async () => {
      await addTeamProjectRole(
        createBrowserApiClient(),
        { organizationId, teamId: team.id, projectId: parsed.data.projectId, role: parsed.data.role },
        { csrfToken: readCsrfCredential() }
      );
    }, w.teams.projects.connected);
  }

  async function changeRole(grant: TeamProjectRole, role: string) {
    const parsed = createTeamProjectRoleSchema(w).safeParse({ role });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? w.common.checkInput);
      return;
    }
    if (grant.role === parsed.data.role) return;
    await run(async () => {
      await changeTeamProjectRole(
        createBrowserApiClient(),
        {
          organizationId,
          teamId: team.id,
          projectId: grant.projectId,
          etag: teamProjectRoleEtag(grant.version),
          role: parsed.data.role
        },
        { csrfToken: readCsrfCredential() }
      );
    }, w.teams.projects.roleSaved);
  }

  async function remove() {
    const grant = pendingRemoval;
    if (grant === undefined) return;
    setPendingRemoval(undefined);
    await run(async () => {
      await removeTeamProjectRole(
        createBrowserApiClient(),
        { organizationId, teamId: team.id, projectId: grant.projectId, etag: teamProjectRoleEtag(grant.version) },
        { csrfToken: readCsrfCredential() }
      );
    }, w.teams.projects.disconnected);
  }

  return {
    add,
    availableProjects,
    changeRole,
    error,
    isPending: mutation.isPending,
    pendingRemoval,
    projectById,
    query,
    remove,
    setPendingRemoval,
    setQuery,
    status,
    visibleGrants
  };
}
