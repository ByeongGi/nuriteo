"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { registryCreateSchema, registryRenameSchema, registryScopeSchema, registryTokenSchema } from "@/app/(admin)/admin/integrations/registries/_schema/registry.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { activateRegistry, createRegistry, deleteRegistry, disableRegistry, mapRegistryScope, renameRegistry, rotateRegistryToken, setDefaultRegistry } from "@/services/registries/api.ts";

import type { AreaFeedback } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import type { FormEvent } from "react";
import type { RegistryConnection, RegistryScopeRoute } from "@nuriteo/api-client";

const validationMessage = "연결 정보가 맞지 않거나 서버에 연결할 수 없습니다. 저장소 주소와 접근 토큰을 확인하고, 내부 인증서를 쓰는 서버라면 사설 인증서를 등록하세요.";

export type RegistryArea = "danger" | "details" | "scopes" | "status" | "token";

export function useNewRegistry() {
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const parsed = registryCreateSchema.safeParse({
      displayName: String(data.get("displayName") ?? ""),
      baseUrl: String(data.get("baseUrl") ?? ""),
      token: String(data.get("token") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? validationMessage);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        const result = await createRegistry(createBrowserApiClient(), parsed.data, options());
        form.reset();
        router.replace(`/admin/integrations/registries/${result.data.id}`);
      } catch (cause) { setError(createFailure(cause)); }
    });
  }

  return { busy: mutation.isPending, create, error };
}

export function useRegistry(initialRegistry: RegistryConnection, initialScopes: readonly RegistryScopeRoute[]) {
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [registry, setRegistry] = useState(initialRegistry);
  const [scopes, setScopes] = useState(initialScopes);
  const [feedback, setFeedback] = useState<AreaFeedback<RegistryArea>>();
  const [dialog, setDialog] = useState<"delete" | "disable">();

  async function run(area: RegistryArea, action: () => Promise<RegistryConnection>, success: string) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try { setRegistry(await action()); setFeedback({ area, error: false, text: success }); }
      catch (error) { setFeedback({ area, error: true, text: registryFailure(error) }); }
      setDialog(undefined);
    });
  }

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = registryRenameSchema.safeParse({ displayName: String(new FormData(event.currentTarget).get("displayName") ?? "") });
    if (!parsed.success) {
      setFeedback({ area: "details", error: true, text: parsed.error.issues[0]?.message ?? validationMessage });
      return;
    }
    await run(
      "details",
      async () => (await renameRegistry(createBrowserApiClient(), registry.id, registry.configVersion, parsed.data.displayName, options())).data,
      "저장소 이름을 변경했습니다."
    );
  }

  async function rotate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = registryTokenSchema.safeParse({ token: String(new FormData(form).get("token") ?? "") });
    if (!parsed.success) {
      setFeedback({ area: "token", error: true, text: parsed.error.issues[0]?.message ?? validationMessage });
      return;
    }
    await run(
      "token",
      async () => (await rotateRegistryToken(createBrowserApiClient(), registry.id, registry.configVersion, parsed.data.token, options())).data,
      "토큰을 교체했습니다. 이제 위에서 연결을 확인하고 활성화하세요."
    );
    form.reset();
  }

  async function mapScope(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = registryScopeSchema.safeParse({
      scope: String(new FormData(form).get("scope") ?? ""),
      connectionId: registry.id
    });
    if (!parsed.success) {
      setFeedback({ area: "scopes", error: true, text: parsed.error.issues[0]?.message ?? validationMessage });
      return;
    }
    const { scope, connectionId } = parsed.data;
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await mapRegistryScope(createBrowserApiClient(), scope, connectionId, options());
        setScopes((items) => replaceScope(items, { scope, connectionId }));
        form.reset();
        setFeedback({ area: "scopes", error: false, text: `${scope} 패키지는 이제 이 저장소에서만 받습니다.` });
      } catch (error) {
        setFeedback({ area: "scopes", error: true, text: scopeFailure(error) });
      }
    });
  }

  async function remove() {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await deleteRegistry(createBrowserApiClient(), registry.id, registry.configVersion, options());
        router.replace("/admin/integrations/registries");
      } catch (error) { setFeedback({ area: "danger", error: true, text: registryFailure(error) }); }
      setDialog(undefined);
    });
  }

  return {
    activate: () => void run("status", async () => (await activateRegistry(createBrowserApiClient(), registry.id, registry.configVersion, options())).data, "연결을 확인하고 활성화했습니다."),
    busy: mutation.isPending,
    closeDialog: () => setDialog(undefined),
    dialog,
    disable: () => void run("status", async () => (await disableRegistry(createBrowserApiClient(), registry.id, registry.configVersion, options())).data, "비활성화했습니다. 이 저장소에 연결된 스코프의 패키지는 받을 수 없습니다."),
    feedback,
    mapScope,
    openDialog: setDialog,
    registry,
    remove: () => void remove(),
    rename,
    rotate,
    scopes,
    setDefault: () => void run("status", async () => (await setDefaultRegistry(createBrowserApiClient(), registry.id, registry.configVersion, options())).data, "기본 저장소로 지정했습니다.")
  };
}

function createFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) return "이미 등록된 저장소입니다. 목록에서 기존 항목을 확인하세요.";
  return registryFailure(error);
}

function options() {
  return { csrfToken: readCsrfCredential() };
}

function scopeFailure(error: unknown): string {
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) return "스코프를 확인하세요. @company처럼 @로 시작하는 영문 소문자 이름이어야 합니다.";
  if (error instanceof ApiError && error.status === 409) return "저장소가 비활성 상태라 스코프를 연결할 수 없습니다. 페이지를 새로고침해 상태를 확인하세요.";
  return registryFailure(error);
}

function replaceScope(routes: readonly RegistryScopeRoute[], replacement: RegistryScopeRoute): readonly RegistryScopeRoute[] {
  const remaining = routes.filter((route) => route.scope !== replacement.scope);
  return [...remaining, replacement].toSorted((left, right) => left.scope.localeCompare(right.scope));
}

function registryFailure(error: unknown): string {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") return "변경이 완료되었을 수 있습니다. 페이지를 새로고침한 뒤 다시 시도하세요.";
  if (error instanceof ApiError && error.status === 412) return "다른 곳에서 저장소가 변경되었습니다. 페이지를 새로고침한 뒤 다시 시도하세요.";
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return "보안을 위해 다시 로그인한 뒤 저장소 변경을 다시 시도하세요.";
  if (error instanceof ApiError && error.status === 403) return "이 저장소를 변경할 관리자 권한이 없습니다.";
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) return validationMessage;
  if (error instanceof ApiError && error.status === 409) return "편집하거나 삭제하기 전에 저장소를 비활성화하세요.";
  return "변경하지 못했습니다. 잠시 후 다시 시도하세요.";
}
