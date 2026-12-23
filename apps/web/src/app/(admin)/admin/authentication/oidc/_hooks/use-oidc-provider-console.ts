"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { createOidcProviderSchemas } from "@/app/(admin)/admin/authentication/oidc/_schema/oidc-provider.ts";
import { useBrowserOrigin } from "@/app/(admin)/admin/_hooks/use-browser-origin.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import {
  activateOidcProvider,
  createOidcProvider,
  deleteOidcProvider,
  disableOidcProvider,
  rotateOidcProviderSecret,
  updateOidcProvider
} from "@/services/oidc/api.ts";

import type { AreaFeedback } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import type { FormEvent } from "react";
import type { OidcProvider } from "@nuriteo/api-client";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

export type OidcProviderArea = "danger" | "details" | "secret" | "status";

export function useNewOidcProvider() {
  const t = useMessages();
  const oidcCopy = t.admin.oidcProviders.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const parsed = createOidcProviderSchemas(t).oidcProviderCreateSchema.safeParse({
      displayName: String(data.get("displayName") ?? ""),
      issuer: String(data.get("issuer") ?? ""),
      clientId: String(data.get("clientId") ?? ""),
      clientSecret: String(data.get("clientSecret") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? oidcCopy.invalid);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        const result = await createOidcProvider(createBrowserApiClient(), parsed.data, options());
        form.reset();
        router.replace(`/admin/authentication/oidc/${result.data.id}`);
      } catch (cause) {
        setError(createFailure(cause, oidcCopy));
      }
    });
  }

  return { busy: mutation.isPending, create, error };
}

export function useOidcProvider(initialProvider: OidcProvider) {
  const t = useMessages();
  const oidcCopy = t.admin.oidcProviders.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const origin = useBrowserOrigin();
  const [provider, setProvider] = useState(initialProvider);
  const [feedback, setFeedback] = useState<AreaFeedback<OidcProviderArea>>();
  const [dialog, setDialog] = useState<"delete" | "disable">();

  async function run(area: OidcProviderArea, action: () => Promise<OidcProvider>, success: string) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        setProvider(await action());
        setFeedback({ area, error: false, text: success });
      } catch (error) {
        setFeedback({ area, error: true, text: providerFailure(error, oidcCopy) });
      }
      setDialog(undefined);
    });
  }

  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const parsed = createOidcProviderSchemas(t).oidcProviderUpdateSchema.safeParse({
      displayName: String(data.get("displayName") ?? ""),
      clientId: String(data.get("clientId") ?? "")
    });
    if (!parsed.success) {
      setFeedback({ area: "details", error: true, text: parsed.error.issues[0]?.message ?? oidcCopy.invalid });
      return;
    }
    await run(
      "details",
      async () =>
        (
          await updateOidcProvider(
            createBrowserApiClient(),
            provider.id,
            provider.configVersion,
            parsed.data,
            options()
          )
        ).data,
      oidcCopy.saved
    );
  }

  async function rotate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = createOidcProviderSchemas(t).oidcProviderSecretSchema.safeParse({
      clientSecret: String(new FormData(form).get("clientSecret") ?? "")
    });
    if (!parsed.success) {
      setFeedback({ area: "secret", error: true, text: parsed.error.issues[0]?.message ?? oidcCopy.invalid });
      return;
    }
    await run(
      "secret",
      async () =>
        (
          await rotateOidcProviderSecret(
            createBrowserApiClient(),
            provider.id,
            provider.configVersion,
            parsed.data.clientSecret,
            options()
          )
        ).data,
      oidcCopy.rotated
    );
    form.reset();
  }

  async function remove() {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await deleteOidcProvider(createBrowserApiClient(), provider.id, provider.configVersion, options());
        router.replace("/admin/authentication/oidc");
      } catch (error) {
        setFeedback({ area: "danger", error: true, text: providerFailure(error, oidcCopy) });
      }
      setDialog(undefined);
    });
  }

  return {
    activate: () =>
      void run(
        "status",
        async () =>
          (
            await activateOidcProvider(
              createBrowserApiClient(),
              provider.id,
              provider.configVersion,
              callbackUrl(window.location.origin, provider.id),
              options()
            )
          ).data,
        oidcCopy.activated
      ),
    busy: mutation.isPending,
    callbackUrl: origin === undefined ? undefined : callbackUrl(origin, provider.id),
    closeDialog: () => setDialog(undefined),
    dialog,
    disable: () =>
      void run(
        "status",
        async () =>
          (await disableOidcProvider(createBrowserApiClient(), provider.id, provider.configVersion, options())).data,
        oidcCopy.disabled
      ),
    feedback,
    openDialog: setDialog,
    provider,
    remove: () => void remove(),
    rotate,
    update
  };
}

function createFailure(error: unknown, oidcCopy: Messages["admin"]["oidcProviders"]["hook"]): string {
  if (error instanceof ApiError && error.status === 409) return oidcCopy.duplicate;
  return providerFailure(error, oidcCopy);
}

function options() {
  return { csrfToken: readCsrfCredential() };
}

function callbackUrl(origin: string, providerId: string): string {
  return `${origin}/api/v1/auth/oidc/${providerId}/callback`;
}

function providerFailure(error: unknown, oidcCopy: Messages["admin"]["oidcProviders"]["hook"]): string {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") return oidcCopy.unknown;
  if (error instanceof ApiError && error.status === 412) return oidcCopy.conflict;
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return oidcCopy.reauth;
  if (error instanceof ApiError && error.status === 403) return oidcCopy.forbidden;
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) return oidcCopy.invalid;
  if (error instanceof ApiError && error.status === 409) return oidcCopy.disableFirst;
  return oidcCopy.failed;
}
