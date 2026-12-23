"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { createGitProviderSchemas } from "@/app/(admin)/admin/integrations/git/_schema/git-provider.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import {
  activateGitProvider,
  createGitProvider,
  deleteGitProvider,
  disableGitProvider,
  updateGitProvider
} from "@/services/git-providers/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { AreaFeedback } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import type { FormEvent } from "react";
import type { GitProviderAdmin, GitProviderKind } from "@nuriteo/api-client";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

export function useGitProviderForm(initialKind: GitProviderKind = "generic") {
  const [kind, setKind] = useState<GitProviderKind>(initialKind);
  return { kind, setKind };
}

export type GitProviderArea = "danger" | "details" | "status";

export function useNewGitProvider() {
  const t = useMessages();
  const gitCopy = t.admin.gitProviders.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = createGitProviderSchemas(t).gitProviderCreateSchema.safeParse(input(new FormData(form)));
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? gitCopy.invalid);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        const result = await createGitProvider(createBrowserApiClient(), parsed.data, options());
        form.reset();
        router.replace(`/admin/integrations/git/${result.data.id}`);
      } catch (cause) {
        setError(createFailure(cause, gitCopy));
      }
    });
  }

  return { busy: mutation.isPending, create, error };
}

export function useGitProvider(initialProvider: GitProviderAdmin) {
  const t = useMessages();
  const gitCopy = t.admin.gitProviders.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [provider, setProvider] = useState(initialProvider);
  const [feedback, setFeedback] = useState<AreaFeedback<GitProviderArea>>();
  const [dialog, setDialog] = useState<"delete" | "disable">();

  async function run(area: GitProviderArea, action: () => Promise<GitProviderAdmin>, success: string) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        setProvider(await action());
        setFeedback({ area, error: false, text: success });
      } catch (error) {
        setFeedback({ area, error: true, text: failure(error, gitCopy) });
      }
      setDialog(undefined);
    });
  }

  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = input(new FormData(event.currentTarget));
    const parsed = createGitProviderSchemas(t).gitProviderUpdateSchema.safeParse({
      displayName: value.displayName,
      apiBaseUrl: value.apiBaseUrl,
      oauthAuthorizationUrl: value.oauthAuthorizationUrl,
      oauthTokenUrl: value.oauthTokenUrl,
      oauthClientId: value.oauthClientId,
      allowsRead: value.allowsRead,
      allowsWrite: value.allowsWrite
    });
    if (!parsed.success) {
      setFeedback({ area: "details", error: true, text: parsed.error.issues[0]?.message ?? gitCopy.invalid });
      return;
    }
    await run(
      "details",
      async () =>
        (await updateGitProvider(createBrowserApiClient(), provider.id, provider.configVersion, parsed.data, options()))
          .data,
      gitCopy.saved
    );
  }

  async function remove() {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await deleteGitProvider(createBrowserApiClient(), provider.id, provider.configVersion, options());
        router.replace("/admin/integrations/git");
      } catch (error) {
        setFeedback({ area: "danger", error: true, text: failure(error, gitCopy) });
      }
      setDialog(undefined);
    });
  }

  return {
    activate: () =>
      void run(
        "status",
        async () =>
          (await activateGitProvider(createBrowserApiClient(), provider.id, provider.configVersion, options())).data,
        gitCopy.activated
      ),
    busy: mutation.isPending,
    closeDialog: () => setDialog(undefined),
    dialog,
    disable: () =>
      void run(
        "status",
        async () =>
          (await disableGitProvider(createBrowserApiClient(), provider.id, provider.configVersion, options())).data,
        gitCopy.disabled
      ),
    feedback,
    openDialog: setDialog,
    provider,
    remove: () => void remove(),
    update
  };
}

function createFailure(error: unknown, gitCopy: Messages["admin"]["gitProviders"]["hook"]): string {
  if (error instanceof ApiError && error.status === 409) return gitCopy.duplicate;
  return failure(error, gitCopy);
}

function options() {
  return { csrfToken: readCsrfCredential() };
}

function input(data: FormData) {
  const nullable = (name: string) => String(data.get(name) ?? "").trim() || null;
  return {
    displayName: String(data.get("displayName") ?? ""),
    kind: String(data.get("kind") ?? "generic") as GitProviderKind,
    host: String(data.get("host") ?? ""),
    port: Number(data.get("port") ?? 443),
    apiBaseUrl: String(data.get("apiBaseUrl") ?? ""),
    oauthAuthorizationUrl: nullable("oauthAuthorizationUrl"),
    oauthTokenUrl: nullable("oauthTokenUrl"),
    oauthClientId: nullable("oauthClientId"),
    allowsRead: data.has("allowsRead"),
    allowsWrite: data.has("allowsWrite")
  };
}

function failure(error: unknown, gitCopy: Messages["admin"]["gitProviders"]["hook"]): string {
  if (error instanceof ApiError && error.status === 412) return gitCopy.conflict;
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return gitCopy.reauth;
  if (error instanceof ApiError && error.status === 403) return gitCopy.forbidden;
  if (error instanceof ApiError && error.status === 409) return gitCopy.disableFirst;
  return gitCopy.invalid;
}
