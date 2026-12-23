"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { createRegistrySchemas } from "@/app/(admin)/admin/integrations/registries/_schema/registry.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import {
  activateRegistry,
  createRegistry,
  deleteRegistry,
  disableRegistry,
  mapRegistryScope,
  renameRegistry,
  rotateRegistryToken,
  setDefaultRegistry
} from "@/services/registries/api.ts";

import type { AreaFeedback } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import type { FormEvent } from "react";
import type { RegistryConnection, RegistryScopeRoute } from "@nuriteo/api-client";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

export type RegistryArea = "danger" | "details" | "scopes" | "status" | "token";

export function useNewRegistry() {
  const t = useMessages();
  const regCopy = t.admin.registries.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const parsed = createRegistrySchemas(t).registryCreateSchema.safeParse({
      displayName: String(data.get("displayName") ?? ""),
      baseUrl: String(data.get("baseUrl") ?? ""),
      token: String(data.get("token") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? regCopy.invalid);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        const result = await createRegistry(createBrowserApiClient(), parsed.data, options());
        form.reset();
        router.replace(`/admin/integrations/registries/${result.data.id}`);
      } catch (cause) {
        setError(createFailure(cause, regCopy));
      }
    });
  }

  return { busy: mutation.isPending, create, error };
}

export function useRegistry(initialRegistry: RegistryConnection, initialScopes: readonly RegistryScopeRoute[]) {
  const t = useMessages();
  const regCopy = t.admin.registries.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [registry, setRegistry] = useState(initialRegistry);
  const [scopes, setScopes] = useState(initialScopes);
  const [feedback, setFeedback] = useState<AreaFeedback<RegistryArea>>();
  const [dialog, setDialog] = useState<"delete" | "disable">();

  async function run(area: RegistryArea, action: () => Promise<RegistryConnection>, success: string) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        setRegistry(await action());
        setFeedback({ area, error: false, text: success });
      } catch (error) {
        setFeedback({ area, error: true, text: registryFailure(error, regCopy) });
      }
      setDialog(undefined);
    });
  }

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = createRegistrySchemas(t).registryRenameSchema.safeParse({
      displayName: String(new FormData(event.currentTarget).get("displayName") ?? "")
    });
    if (!parsed.success) {
      setFeedback({ area: "details", error: true, text: parsed.error.issues[0]?.message ?? regCopy.invalid });
      return;
    }
    await run(
      "details",
      async () =>
        (
          await renameRegistry(
            createBrowserApiClient(),
            registry.id,
            registry.configVersion,
            parsed.data.displayName,
            options()
          )
        ).data,
      regCopy.renamed
    );
  }

  async function rotate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = createRegistrySchemas(t).registryTokenSchema.safeParse({
      token: String(new FormData(form).get("token") ?? "")
    });
    if (!parsed.success) {
      setFeedback({ area: "token", error: true, text: parsed.error.issues[0]?.message ?? regCopy.invalid });
      return;
    }
    await run(
      "token",
      async () =>
        (
          await rotateRegistryToken(
            createBrowserApiClient(),
            registry.id,
            registry.configVersion,
            parsed.data.token,
            options()
          )
        ).data,
      regCopy.rotated
    );
    form.reset();
  }

  async function mapScope(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = createRegistrySchemas(t).registryScopeSchema.safeParse({
      scope: String(new FormData(form).get("scope") ?? ""),
      connectionId: registry.id
    });
    if (!parsed.success) {
      setFeedback({ area: "scopes", error: true, text: parsed.error.issues[0]?.message ?? regCopy.invalid });
      return;
    }
    const { scope, connectionId } = parsed.data;
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await mapRegistryScope(createBrowserApiClient(), scope, connectionId, options());
        setScopes((items) => replaceScope(items, { scope, connectionId }));
        form.reset();
        setFeedback({ area: "scopes", error: false, text: formatMessage(regCopy.scopeMapped, { scope }) });
      } catch (error) {
        setFeedback({ area: "scopes", error: true, text: scopeFailure(error, regCopy) });
      }
    });
  }

  async function remove() {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await deleteRegistry(createBrowserApiClient(), registry.id, registry.configVersion, options());
        router.replace("/admin/integrations/registries");
      } catch (error) {
        setFeedback({ area: "danger", error: true, text: registryFailure(error, regCopy) });
      }
      setDialog(undefined);
    });
  }

  return {
    activate: () =>
      void run(
        "status",
        async () =>
          (await activateRegistry(createBrowserApiClient(), registry.id, registry.configVersion, options())).data,
        regCopy.activated
      ),
    busy: mutation.isPending,
    closeDialog: () => setDialog(undefined),
    dialog,
    disable: () =>
      void run(
        "status",
        async () =>
          (await disableRegistry(createBrowserApiClient(), registry.id, registry.configVersion, options())).data,
        regCopy.disabled
      ),
    feedback,
    mapScope,
    openDialog: setDialog,
    registry,
    remove: () => void remove(),
    rename,
    rotate,
    scopes,
    setDefault: () =>
      void run(
        "status",
        async () =>
          (await setDefaultRegistry(createBrowserApiClient(), registry.id, registry.configVersion, options())).data,
        regCopy.defaultSet
      )
  };
}

function createFailure(error: unknown, regCopy: Messages["admin"]["registries"]["hook"]): string {
  if (error instanceof ApiError && error.status === 409) return regCopy.duplicate;
  return registryFailure(error, regCopy);
}

function options() {
  return { csrfToken: readCsrfCredential() };
}

function scopeFailure(error: unknown, regCopy: Messages["admin"]["registries"]["hook"]): string {
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) return regCopy.invalidScope;
  if (error instanceof ApiError && error.status === 409) return regCopy.inactiveScope;
  return registryFailure(error, regCopy);
}

function replaceScope(
  routes: readonly RegistryScopeRoute[],
  replacement: RegistryScopeRoute
): readonly RegistryScopeRoute[] {
  const remaining = routes.filter((route) => route.scope !== replacement.scope);
  return [...remaining, replacement].toSorted((left, right) => left.scope.localeCompare(right.scope));
}

function registryFailure(error: unknown, regCopy: Messages["admin"]["registries"]["hook"]): string {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") return regCopy.unknown;
  if (error instanceof ApiError && error.status === 412) return regCopy.conflict;
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return regCopy.reauth;
  if (error instanceof ApiError && error.status === 403) return regCopy.forbidden;
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) return regCopy.invalid;
  if (error instanceof ApiError && error.status === 409) return regCopy.disableFirst;
  return regCopy.failed;
}
