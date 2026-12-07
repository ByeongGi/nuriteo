"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { oidcProviderCreateSchema, oidcProviderSecretSchema, oidcProviderUpdateSchema } from "@/app/(admin)/admin/authentication/oidc/_schema/oidc-provider.ts";
import { useBrowserOrigin } from "@/app/(admin)/admin/_hooks/use-browser-origin.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { activateOidcProvider, createOidcProvider, deleteOidcProvider, disableOidcProvider, rotateOidcProviderSecret, updateOidcProvider } from "@/services/oidc/api.ts";

import type { AreaFeedback } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import type { FormEvent } from "react";
import type { OidcProvider } from "@nuriteo/api-client";

const validationMessage = "연결 정보가 맞지 않거나 서버에 연결할 수 없습니다. 발급자 주소, 클라이언트 ID와 비밀키, 등록한 리디렉션 주소를 확인하세요.";

export type OidcProviderArea = "danger" | "details" | "secret" | "status";

export function useNewOidcProvider() {
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const parsed = oidcProviderCreateSchema.safeParse({
      displayName: String(data.get("displayName") ?? ""),
      issuer: String(data.get("issuer") ?? ""),
      clientId: String(data.get("clientId") ?? ""),
      clientSecret: String(data.get("clientSecret") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? validationMessage);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        const result = await createOidcProvider(createBrowserApiClient(), parsed.data, options());
        form.reset();
        router.replace(`/admin/authentication/oidc/${result.data.id}`);
      } catch (cause) { setError(createFailure(cause)); }
    });
  }

  return { busy: mutation.isPending, create, error };
}

export function useOidcProvider(initialProvider: OidcProvider) {
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const origin = useBrowserOrigin();
  const [provider, setProvider] = useState(initialProvider);
  const [feedback, setFeedback] = useState<AreaFeedback<OidcProviderArea>>();
  const [dialog, setDialog] = useState<"delete" | "disable">();

  async function run(area: OidcProviderArea, action: () => Promise<OidcProvider>, success: string) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try { setProvider(await action()); setFeedback({ area, error: false, text: success }); }
      catch (error) { setFeedback({ area, error: true, text: providerFailure(error) }); }
      setDialog(undefined);
    });
  }

  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const parsed = oidcProviderUpdateSchema.safeParse({
      displayName: String(data.get("displayName") ?? ""),
      clientId: String(data.get("clientId") ?? "")
    });
    if (!parsed.success) {
      setFeedback({ area: "details", error: true, text: parsed.error.issues[0]?.message ?? validationMessage });
      return;
    }
    await run("details", async () => (await updateOidcProvider(createBrowserApiClient(), provider.id, provider.configVersion, parsed.data, options())).data, "연결 정보를 저장했습니다.");
  }

  async function rotate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = oidcProviderSecretSchema.safeParse({ clientSecret: String(new FormData(form).get("clientSecret") ?? "") });
    if (!parsed.success) {
      setFeedback({ area: "secret", error: true, text: parsed.error.issues[0]?.message ?? validationMessage });
      return;
    }
    await run("secret", async () => (await rotateOidcProviderSecret(createBrowserApiClient(), provider.id, provider.configVersion, parsed.data.clientSecret, options())).data, "비밀키를 교체했습니다. 이제 위에서 연결을 확인하고 활성화하세요.");
    form.reset();
  }

  async function remove() {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await deleteOidcProvider(createBrowserApiClient(), provider.id, provider.configVersion, options());
        router.replace("/admin/authentication/oidc");
      } catch (error) { setFeedback({ area: "danger", error: true, text: providerFailure(error) }); }
      setDialog(undefined);
    });
  }

  return {
    activate: () => void run("status", async () => (await activateOidcProvider(createBrowserApiClient(), provider.id, provider.configVersion, callbackUrl(window.location.origin, provider.id), options())).data, "연결을 확인했습니다. 이제 로그인 화면에 표시됩니다."),
    busy: mutation.isPending,
    callbackUrl: origin === undefined ? undefined : callbackUrl(origin, provider.id),
    closeDialog: () => setDialog(undefined),
    dialog,
    disable: () => void run("status", async () => (await disableOidcProvider(createBrowserApiClient(), provider.id, provider.configVersion, options())).data, "비활성화했습니다. 로그인 화면에서 사라졌습니다."),
    feedback,
    openDialog: setDialog,
    provider,
    remove: () => void remove(),
    rotate,
    update
  };
}

function createFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) return "이름이나 발급자 주소가 같은 로그인 제공자가 이미 있습니다. 다른 이름을 쓰거나 목록에서 기존 항목을 확인하세요.";
  return providerFailure(error);
}

function options() {
  return { csrfToken: readCsrfCredential() };
}

function callbackUrl(origin: string, providerId: string): string {
  return `${origin}/api/v1/auth/oidc/${providerId}/callback`;
}

function providerFailure(error: unknown): string {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") return "변경이 완료되었을 수 있습니다. 페이지를 새로고침한 뒤 다시 시도하세요.";
  if (error instanceof ApiError && error.status === 412) return "다른 곳에서 제공자가 변경되었습니다. 페이지를 새로고침한 뒤 다시 시도하세요.";
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return "보안을 위해 다시 로그인한 뒤 제공자 변경을 다시 시도하세요.";
  if (error instanceof ApiError && error.status === 403) return "이 제공자를 변경할 관리자 권한이 없습니다.";
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) return validationMessage;
  if (error instanceof ApiError && error.status === 409) return "먼저 제공자를 비활성화하고 연결된 계정을 제거한 뒤 삭제하세요.";
  return "변경하지 못했습니다. 잠시 후 다시 시도하세요.";
}
