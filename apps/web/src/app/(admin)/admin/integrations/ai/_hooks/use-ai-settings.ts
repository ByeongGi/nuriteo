"use client";

import type { AiSettings, AiSettingsUpdate } from "@nuriteo/api-client";
import { useState } from "react";
import type { FormEvent } from "react";

import type { AreaFeedback } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { aiSettingsSchema } from "@/app/(admin)/admin/integrations/ai/_schema/ai-settings.ts";
import type { AiSettingsForm } from "@/app/(admin)/admin/integrations/ai/_schema/ai-settings.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { updateAiSettings } from "@/services/ai/api.ts";

export type AiSettingsArea = "key" | "settings";

export function useAiSettings(initialSettings: AiSettings) {
  const mutation = useExclusiveMutation();
  const [settings, setSettings] = useState(initialSettings);
  const [form, setForm] = useState<AiSettingsForm>(() => formFor(initialSettings));
  const [feedback, setFeedback] = useState<AreaFeedback<AiSettingsArea>>();
  const [confirmingKeyDelete, setConfirmingKeyDelete] = useState(false);

  function update<Key extends keyof AiSettingsForm>(key: Key, value: AiSettingsForm[Key]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function save(area: AiSettingsArea, extra: Pick<AiSettingsUpdate, "apiKey" | "clearApiKey">, success: string) {
    const parsed = aiSettingsSchema.safeParse(form);
    if (!parsed.success) {
      setFeedback({ area, error: true, text: parsed.error.issues[0]?.message ?? "입력값을 확인하세요." });
      return;
    }
    const value = parsed.data;
    const willHaveKey = extra.clearApiKey === true ? false : extra.apiKey !== undefined || settings.hasApiKey;
    if (value.enabled && value.provider === "anthropic" && !willHaveKey) {
      setFeedback({ area, error: true, text: "Anthropic을 사용하려면 API 키를 먼저 저장하세요." });
      return;
    }
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await updateAiSettings(createBrowserApiClient(), settings.configVersion, {
          enabled: value.enabled,
          provider: value.provider,
          baseUrl: value.baseUrl.length === 0 ? null : value.baseUrl,
          model: value.model,
          maxOutputTokens: value.maxOutputTokens,
          requestsPerHour: value.requestsPerHour,
          tokensPerDay: value.tokensPerDay,
          inlineCompletionEnabled: value.inlineCompletionEnabled,
          ...extra
        }, { csrfToken: readCsrfCredential() });
        setSettings(result.data);
        setForm(formFor(result.data));
        setFeedback({ area, error: false, text: success });
      } catch (error) {
        setFeedback({ area, error: true, text: failure(error) });
      }
      setConfirmingKeyDelete(false);
    });
  }

  return {
    busy: mutation.isPending,
    confirmingKeyDelete,
    feedback,
    form,
    settings,
    update,
    closeKeyDelete: () => setConfirmingKeyDelete(false),
    openKeyDelete: () => setConfirmingKeyDelete(true),
    saveSettings: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void save("settings", {}, "설정을 저장했습니다.");
    },
    saveKey: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const key = form.apiKey.trim();
      if (key.length === 0) {
        setFeedback({ area: "key", error: true, text: "새 API 키를 입력하세요." });
        return;
      }
      void save("key", { apiKey: key }, "API 키를 암호화해 저장했습니다.");
    },
    deleteKey: () => void save("key", { clearApiKey: true }, "API 키를 삭제했습니다.")
  };
}

function formFor(settings: AiSettings): AiSettingsForm {
  return {
    enabled: settings.enabled,
    provider: settings.provider,
    baseUrl: settings.baseUrl ?? "",
    model: settings.model,
    maxOutputTokens: settings.maxOutputTokens,
    requestsPerHour: settings.requestsPerHour,
    tokensPerDay: settings.tokensPerDay,
    inlineCompletionEnabled: settings.inlineCompletionEnabled,
    apiKey: ""
  };
}

function failure(error: unknown): string {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") return "변경이 완료되었을 수 있습니다. 페이지를 새로고침한 뒤 다시 시도하세요.";
  if (error instanceof ApiError && error.status === 412) return "다른 곳에서 설정이 바뀌었습니다. 페이지를 새로고침한 뒤 다시 시도하세요.";
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return "보안을 위해 다시 로그인한 뒤 API 키 변경을 다시 시도하세요.";
  if (error instanceof ApiError && error.status === 403) return "AI 설정을 바꿀 관리자 권한이 없습니다.";
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) return "입력값이 올바르지 않습니다. 제공자, Base URL, 모델과 한도를 확인하세요.";
  return "저장하지 못했습니다. 잠시 후 다시 시도하세요.";
}
