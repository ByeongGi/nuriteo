"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { gitProviderCreateSchema, gitProviderUpdateSchema } from "@/app/(admin)/admin/integrations/git/_schema/git-provider.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { activateGitProvider, createGitProvider, deleteGitProvider, disableGitProvider, updateGitProvider } from "@/services/git-providers/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { AreaFeedback } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import type { FormEvent } from "react";
import type { GitProviderAdmin, GitProviderKind } from "@nuriteo/api-client";

const validationMessage = "처리하지 못했습니다. 서버 주소, API 주소, OAuth 정보와 접근 권한을 확인한 뒤 다시 시도하세요.";

export function useGitProviderForm(initialKind: GitProviderKind = "generic") {
  const [kind, setKind] = useState<GitProviderKind>(initialKind);
  return { kind, setKind };
}

export type GitProviderArea = "danger" | "details" | "status";

export function useNewGitProvider() {
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = gitProviderCreateSchema.safeParse(input(new FormData(form)));
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? validationMessage);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        const result = await createGitProvider(createBrowserApiClient(), parsed.data, options());
        form.reset();
        router.replace(`/admin/integrations/git/${result.data.id}`);
      } catch (cause) { setError(createFailure(cause)); }
    });
  }

  return { busy: mutation.isPending, create, error };
}

export function useGitProvider(initialProvider: GitProviderAdmin) {
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [provider, setProvider] = useState(initialProvider);
  const [feedback, setFeedback] = useState<AreaFeedback<GitProviderArea>>();
  const [dialog, setDialog] = useState<"delete" | "disable">();

  async function run(area: GitProviderArea, action: () => Promise<GitProviderAdmin>, success: string) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try { setProvider(await action()); setFeedback({ area, error: false, text: success }); }
      catch (error) { setFeedback({ area, error: true, text: failure(error) }); }
      setDialog(undefined);
    });
  }

  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = input(new FormData(event.currentTarget));
    const parsed = gitProviderUpdateSchema.safeParse({
      displayName: value.displayName,
      apiBaseUrl: value.apiBaseUrl,
      oauthAuthorizationUrl: value.oauthAuthorizationUrl,
      oauthTokenUrl: value.oauthTokenUrl,
      oauthClientId: value.oauthClientId,
      allowsRead: value.allowsRead,
      allowsWrite: value.allowsWrite
    });
    if (!parsed.success) {
      setFeedback({ area: "details", error: true, text: parsed.error.issues[0]?.message ?? validationMessage });
      return;
    }
    await run("details", async () => (await updateGitProvider(createBrowserApiClient(), provider.id, provider.configVersion, parsed.data, options())).data, "연결 정보를 저장했습니다. 이제 위에서 연결을 확인하고 활성화하세요.");
  }

  async function remove() {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await deleteGitProvider(createBrowserApiClient(), provider.id, provider.configVersion, options());
        router.replace("/admin/integrations/git");
      } catch (error) { setFeedback({ area: "danger", error: true, text: failure(error) }); }
      setDialog(undefined);
    });
  }

  return {
    activate: () => void run("status", async () => (await activateGitProvider(createBrowserApiClient(), provider.id, provider.configVersion, options())).data, "연결을 확인했습니다. 이제 프로젝트에서 사용할 수 있습니다."),
    busy: mutation.isPending,
    closeDialog: () => setDialog(undefined),
    dialog,
    disable: () => void run("status", async () => (await disableGitProvider(createBrowserApiClient(), provider.id, provider.configVersion, options())).data, "비활성화했습니다. 이제 연결 정보를 바꿀 수 있습니다."),
    feedback,
    openDialog: setDialog,
    provider,
    remove: () => void remove(),
    update
  };
}

function createFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) return "이미 등록된 Git 서버입니다. 목록에서 기존 항목을 확인하세요.";
  return failure(error);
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

function failure(error: unknown): string {
  if (error instanceof ApiError && error.status === 412) return "다른 곳에서 제공자가 변경되었습니다. 페이지를 새로고침한 뒤 다시 시도하세요.";
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return "보안을 위해 다시 로그인한 뒤 Git 제공자 변경을 다시 시도하세요.";
  if (error instanceof ApiError && error.status === 403) return "이 Git 제공자를 변경할 관리자 권한이 없습니다.";
  if (error instanceof ApiError && error.status === 409) return "편집하거나 삭제하기 전에 제공자를 비활성화하세요.";
  return validationMessage;
}
