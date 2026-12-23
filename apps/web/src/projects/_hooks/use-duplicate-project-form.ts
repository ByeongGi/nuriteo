"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { duplicateSchema } from "@/projects/_schema/project-duplicate.ts";
import {
  duplicateError,
  duplicateIdempotencyKey,
  studioHref,
  type DuplicateSource
} from "@/projects/_utils/project-duplicate.ts";
import { ApiError } from "@/services/http/api.ts";
import { duplicateProject, duplicateSharedProject } from "@/services/project-sharing/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { Workspace } from "@nuriteo/api-client";
import type { FormEvent } from "react";

type LoadStatus = "loading" | "ready" | "signed-out" | "unavailable";

interface Attempt {
  readonly key: string;
  readonly signature: string;
}

export function useDuplicateProjectForm(source: DuplicateSource, initialWorkspaces?: readonly Workspace[]) {
  const t = useMessages();
  const router = useRouter();
  const [workspaces, setWorkspaces] = useState<readonly Workspace[] | undefined>(initialWorkspaces);
  const [selectedScope, setSelectedScope] = useState(initialWorkspaces?.[0]?.storageScopeId ?? "");
  const [status, setStatus] = useState<LoadStatus>(initialWorkspaces === undefined ? "loading" : "ready");
  const [error, setError] = useState<string>();
  const [sessionEnded, setSessionEnded] = useState(false);
  const [pending, setPending] = useState(false);
  const attempt = useRef<Attempt | undefined>(undefined);

  useEffect(() => {
    if (initialWorkspaces !== undefined) return;
    const controller = new AbortController();
    void getCurrentWorkspaces(createBrowserApiClient(), { signal: controller.signal })
      .then((result) => {
        setWorkspaces(result.data.workspaces);
        setSelectedScope(result.data.workspaces[0]?.storageScopeId ?? "");
        setStatus("ready");
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setStatus(cause instanceof ApiError && cause.status === 401 ? "signed-out" : "unavailable");
      });
    return () => controller.abort();
  }, [initialWorkspaces]);

  async function duplicate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const workspace = workspaces?.find((item) => item.storageScopeId === selectedScope);
    if (workspace === undefined || pending) return;
    const data = new FormData(event.currentTarget);
    const parsed = duplicateSchema(t).safeParse({
      slug: String(data.get("slug") ?? ""),
      name: String(data.get("name") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message);
      setSessionEnded(false);
      return;
    }
    const { slug, name } = parsed.data;
    // The same input retries with the same key so an unknown commit outcome resolves safely.
    const signature = JSON.stringify([source, selectedScope, slug, name]);
    if (attempt.current?.signature !== signature) {
      attempt.current = { key: duplicateIdempotencyKey(), signature };
    }
    const destination = {
      destinationOwner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
      slug,
      name,
      idempotencyKey: attempt.current.key
    };
    setPending(true);
    setError(undefined);
    setSessionEnded(false);
    try {
      const client = createBrowserApiClient();
      const options = { csrfToken: readCsrfCredential() };
      const result =
        source.kind === "project"
          ? await duplicateProject(
              client,
              { owner: source.owner, projectId: source.projectId, ...destination },
              options
            )
          : await duplicateSharedProject(client, { token: source.token, ...destination }, options);
      router.push(studioHref(workspace.storageScopeId, result.data.project.id));
    } catch (cause) {
      setSessionEnded(cause instanceof ApiError && cause.status === 401);
      setError(duplicateError(cause, source, t));
    } finally {
      setPending(false);
    }
  }

  return { duplicate, error, pending, selectedScope, sessionEnded, setSelectedScope, status, workspaces };
}
