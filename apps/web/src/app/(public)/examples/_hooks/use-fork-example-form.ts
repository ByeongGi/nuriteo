"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { createForkExampleSchema } from "@/app/(public)/examples/_schema/fork-example.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { ApiError } from "@/services/http/api.ts";
import { forkPublishedExample } from "@/services/published-examples/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { PublicPublishedExample, Workspace } from "@nuriteo/api-client";
import type { FormEvent } from "react";

interface Attempt {
  readonly key: string;
  readonly signature: string;
}

type ExampleMessages = Messages["publicPages"]["examples"];

export function useForkExampleForm(
  example: PublicPublishedExample,
  initialWorkspaces: readonly Workspace[] | undefined
) {
  const t = useMessages();
  const router = useRouter();
  const [workspaces, setWorkspaces] = useState<readonly Workspace[] | undefined>(initialWorkspaces);
  const [selectedScope, setSelectedScope] = useState(initialWorkspaces?.[0]?.storageScopeId ?? "");
  const [status, setStatus] = useState<"loading" | "ready" | "signed-out" | "unavailable">(
    initialWorkspaces === undefined ? "loading" : "ready"
  );
  const [error, setError] = useState<string>();
  const [forkSessionEnded, setForkSessionEnded] = useState(false);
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

  async function fork(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const workspace = workspaces?.find((item) => item.storageScopeId === selectedScope);
    if (workspace === undefined || pending) return;
    const data = new FormData(event.currentTarget);
    const parsed = createForkExampleSchema(t).safeParse({
      slug: String(data.get("slug") ?? ""),
      name: String(data.get("name") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t.publicPages.examples.forkInputError);
      setForkSessionEnded(false);
      return;
    }
    const { slug, name } = parsed.data;
    const signature = JSON.stringify([example.publicId, example.versionNumber, selectedScope, slug, name]);
    if (attempt.current?.signature !== signature) {
      attempt.current = { key: `published-example-fork-${crypto.randomUUID()}`, signature };
    }
    setPending(true);
    setError(undefined);
    setForkSessionEnded(false);
    try {
      const result = await forkPublishedExample(
        createBrowserApiClient(),
        {
          publicId: example.publicId,
          versionNumber: example.versionNumber,
          destinationOwner: {
            ownerType: workspace.ownerType,
            ownerId: workspace.ownerId
          },
          slug,
          name,
          idempotencyKey: attempt.current.key
        },
        { csrfToken: readCsrfCredential() }
      );
      router.push(
        `/workspaces/${encodeURIComponent(workspace.storageScopeId)}/projects/${encodeURIComponent(result.data.project.id)}/studio`
      );
    } catch (cause) {
      setForkSessionEnded(cause instanceof ApiError && cause.status === 401);
      setError(forkError(cause, t.publicPages.examples));
    } finally {
      setPending(false);
    }
  }

  return {
    error,
    fork,
    forkSessionEnded,
    pending,
    selectedScope,
    setSelectedScope,
    status,
    workspaces
  };
}

function forkError(error: unknown, e: ExampleMessages): string {
  if (error instanceof ApiError) {
    if (error.code === "COMMIT_OUTCOME_UNKNOWN") {
      return e.forkOutcomeUnknown;
    }
    if (error.status === 401) return e.forkSessionEnded;
    if (error.status === 403) return e.forkForbidden;
    if (error.status === 404) return e.forkNotFound;
    if (error.status === 409) return e.forkConflict;
    if (error.status === 400 || error.status === 422) return e.forkInputError;
  }
  return e.forkFailed;
}
