"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { createProjectGeneralSchema } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/general/_schema/project-general.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { projectError, readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { renameProject } from "@/services/projects/api.ts";

import type { FormEvent } from "react";
import type { Project } from "@nuriteo/api-client";

export function useProjectGeneralSettings(initialEtag: string, initialProject: Project) {
  const mutation = useExclusiveMutation();
  const router = useRouter();
  const w = useMessages().workspacePages;
  const messages = useMessages();
  const [project, setProject] = useState(initialProject);
  const [etag, setEtag] = useState(initialEtag);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = createProjectGeneralSchema(w).safeParse({
      name: String(new FormData(event.currentTarget).get("name") ?? "")
    });
    if (!parsed.success) {
      setFeedback({ error: true, text: parsed.error.issues[0]?.message ?? w.common.checkInput });
      return;
    }
    const name = parsed.data.name.trim();
    if (name === project.name) return;
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await renameProject(
          createBrowserApiClient(),
          {
            owner: { ownerType: project.ownerType, ownerId: project.ownerId },
            projectId: project.id,
            etag,
            name
          },
          { csrfToken: readCsrfCredential() }
        );
        setProject(result.data);
        setEtag(result.etag);
        setFeedback({ error: false, text: w.project.general.nameSaved });
        router.refresh();
      } catch (error) {
        setFeedback({ error: true, text: projectError(error, "project-profile", messages).message });
      }
    });
  }

  return {
    feedback,
    isPending: mutation.isPending,
    project,
    rename
  };
}
