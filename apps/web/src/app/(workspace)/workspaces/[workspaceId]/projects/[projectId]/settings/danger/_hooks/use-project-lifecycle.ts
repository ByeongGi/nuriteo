"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useProjectMutation } from "@/projects/_hooks/use-project-mutation.ts";
import { projectHref } from "@/projects/_utils/project-links.ts";
import { archiveProject, deleteProject, restoreProject } from "@/services/projects/api.ts";

import type { Project } from "@nuriteo/api-client";

export function useProjectLifecycle(initialProject: Project, initialEtag: string, workspaceId: string) {
  const router = useRouter();
  const w = useMessages().workspacePages;
  const { error, isPending, mutate, needsReconciliation, reconcile } = useProjectMutation();
  const [project, setProject] = useState(initialProject);
  const [etag, setEtag] = useState(initialEtag);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [status, setStatus] = useState<string>();
  const owner = { ownerType: project.ownerType, ownerId: project.ownerId };

  useEffect(() => {
    setProject(initialProject);
    setEtag(initialEtag);
  }, [initialEtag, initialProject]);

  async function changeLifecycle(action: "archive" | "restore") {
    setStatus(undefined);
    await mutate("project-lifecycle", async () => {
      const result = await (action === "archive" ? archiveProject : restoreProject)(
        createBrowserApiClient(),
        { owner, projectId: project.id, etag },
        { csrfToken: readCsrfCredential() }
      );
      setProject(result.data);
      setEtag(result.etag);
      setStatus(action === "archive" ? w.project.lifecycle.archived : w.project.lifecycle.restored);
      router.refresh();
    });
  }

  async function remove() {
    setIsConfirmingDelete(false);
    setStatus(undefined);
    await mutate("project-delete", async () => {
      await deleteProject(
        createBrowserApiClient(),
        { owner, projectId: project.id, etag, name: project.name },
        { csrfToken: readCsrfCredential() }
      );
      router.replace(projectHref(workspaceId, "active"));
    });
  }

  return {
    changeLifecycle,
    error,
    isConfirmingDelete,
    isPending,
    needsReconciliation,
    project,
    reconcile,
    remove,
    setIsConfirmingDelete,
    status
  };
}
