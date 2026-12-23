"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { createProjectCreateSchema } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_schema/project-create.ts";
import type { ProjectSource } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_schema/project-create.ts";
import { formatMessage } from "@/i18n/format.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import type { WorkspacePagesMessages } from "@/i18n/messages/areas/workspace-pages.ts";
import type { Messages } from "@/i18n/messages/index.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { PROJECT_ARCHIVE_FIELD } from "@/projects/_components/project-zip-import-field.tsx";
import { useProjectMutation } from "@/projects/_hooks/use-project-mutation.ts";
import {
  inferProjectTemplate,
  PROJECT_IMPORT_LIMITS,
  ProjectImportError,
  projectImportErrorMessage,
  readProjectZip
} from "@/projects/_utils/project-file-import.ts";
import { formatByteLimit } from "@/projects/_utils/project-limits.ts";
import { projectStudioHref } from "@/projects/_utils/project-links.ts";
import { createProject } from "@/services/projects/api.ts";

import type { Project, Workspace } from "@nuriteo/api-client";
import type { FormEvent } from "react";
import type { RuntimeBundleFile } from "#src/runtime/runtime-adapter.ts";

type CreatePhase = "creating" | "uploading";

export function useProjectCreateForm(workspace: Workspace) {
  const router = useRouter();
  const t = useMessages();
  const { error, isPending, mutate, needsReconciliation, reject } = useProjectMutation();
  const [phase, setPhase] = useState<CreatePhase>("creating");
  const [createdHref, setCreatedHref] = useState<string>();

  async function create(event: FormEvent<HTMLFormElement>, source: ProjectSource) {
    event.preventDefault();
    setCreatedHref(undefined);
    const data = new FormData(event.currentTarget);
    let imported: readonly RuntimeBundleFile[] | undefined;
    if (source === "zip") {
      const read = await readArchiveField(data.get(PROJECT_ARCHIVE_FIELD), t.workspacePages.project.create, t);
      if (typeof read === "string") {
        reject(read);
        return;
      }
      imported = read;
    }
    const parsed = createProjectCreateSchema(t).safeParse({
      name: String(data.get("name") ?? ""),
      slug: String(data.get("slug") ?? ""),
      templateId: imported === undefined ? data.get("templateId") : inferProjectTemplate(imported)
    });
    if (!parsed.success) {
      reject(parsed.error.issues[0]?.message);
      return;
    }
    await mutate("project-create", async () => {
      setPhase("creating");
      const client = createBrowserApiClient();
      const result = await createProject(
        client,
        {
          owner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
          slug: parsed.data.slug,
          name: parsed.data.name,
          templateId: parsed.data.templateId
        },
        { csrfToken: readCsrfCredential() }
      );
      const href = projectStudioHref(workspace.storageScopeId, result.data.id);
      if (imported !== undefined) {
        setPhase("uploading");
        try {
          await saveImportedFiles(result.data, result.etag, imported);
        } catch {
          // The Project exists; only its first Save failed. Offer to open it rather than create it again.
          setCreatedHref(href);
          reject(t.workspacePages.project.create.zipSaveFailed);
          return;
        }
      }
      router.replace(href);
    });
  }

  return { create, createdHref, error, isPending, needsReconciliation, phase };
}

/** Returns the archive's files, or a message to show when the archive cannot be used. */
async function readArchiveField(
  value: FormDataEntryValue | null,
  c: WorkspacePagesMessages["project"]["create"],
  t: Pick<Messages, "projectPanels">
): Promise<readonly RuntimeBundleFile[] | string> {
  if (!(value instanceof File) || value.size === 0) return c.zipRequired;
  if (value.size > PROJECT_IMPORT_LIMITS.maxArchiveBytes) {
    return formatMessage(c.zipTooLarge, { limit: formatByteLimit(PROJECT_IMPORT_LIMITS.maxArchiveBytes) });
  }
  try {
    return (await readProjectZip(new Uint8Array(await value.arrayBuffer()))).files;
  } catch (cause) {
    return cause instanceof ProjectImportError ? projectImportErrorMessage(cause, t) : c.zipUnreadable;
  }
}

/** Saves the imported files as the new Project's first version, through the same Save path Studio uses. */
async function saveImportedFiles(
  project: Project,
  projectEtag: string,
  files: readonly RuntimeBundleFile[]
): Promise<void> {
  const { saveCurrentProject } = await import("#src/save/project-save.ts");
  await saveCurrentProject({
    client: createBrowserApiClient(),
    csrfToken: readCsrfCredential(),
    owner: { ownerType: project.ownerType, ownerId: project.ownerId },
    projectId: project.id,
    storageScopeId: project.storageScopeId,
    projectEtag,
    snapshotCurrentTree: () => ({ revision: 0, files }),
    currentRevision: () => 0
  });
}
