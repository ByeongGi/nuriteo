"use client";

import { useRouter } from "next/navigation";

import { projectCreateSchema } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_schema/project-create.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useProjectMutation } from "@/projects/_hooks/use-project-mutation.ts";
import { projectStudioHref } from "@/projects/_utils/project-links.ts";
import { createProject } from "@/services/projects/api.ts";

import type { Workspace } from "@nuriteo/api-client";
import type { FormEvent } from "react";

export function useProjectCreateForm(workspace: Workspace) {
  const router = useRouter();
  const { error, isPending, mutate, needsReconciliation, reject } = useProjectMutation();

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const parsed = projectCreateSchema.safeParse({
      name: String(data.get("name") ?? ""),
      slug: String(data.get("slug") ?? ""),
      templateId: data.get("templateId")
    });
    if (!parsed.success) {
      reject(parsed.error.issues[0]?.message);
      return;
    }
    await mutate("project-create", async () => {
      const result = await createProject(createBrowserApiClient(), {
        owner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
        slug: parsed.data.slug,
        name: parsed.data.name,
        templateId: parsed.data.templateId
      }, { csrfToken: readCsrfCredential() });
      router.replace(projectStudioHref(workspace.storageScopeId, result.data.id));
    });
  }

  return { create, error, isPending, needsReconciliation };
}
