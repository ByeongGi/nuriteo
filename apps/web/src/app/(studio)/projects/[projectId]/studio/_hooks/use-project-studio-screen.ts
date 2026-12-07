"use client";

import { useState } from "react";

import type { Project } from "@nuriteo/api-client";

import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { getProject } from "@/services/projects/api.ts";

export function useProjectStudioScreen(initialProject: Project, initialEtag: string) {
  const [project, setProject] = useState(initialProject);
  const [etag, setEtag] = useState(initialEtag);
  const [openCount, setOpenCount] = useState(0);

  function commitProject(result: { readonly projectEtag: string; readonly projectVersion: number }) {
    setEtag(result.projectEtag);
    setProject((current) => ({ ...current, version: result.projectVersion }));
  }

  async function reopenProject() {
    const latest = await getProject(createBrowserApiClient(), {
      owner: { ownerType: project.ownerType, ownerId: project.ownerId },
      projectId: project.id
    });
    setProject(latest.data);
    setEtag(latest.etag);
    setOpenCount((count) => count + 1);
  }

  return { commitProject, etag, openCount, project, reopenProject };
}
