"use client";

import type { AiSettings, AiSettingsUpdate } from "@nuriteo/api-client";
import { useState } from "react";
import type { FormEvent } from "react";

import type { AreaFeedback } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";
import { createAiSettingsSchema } from "@/app/(admin)/admin/integrations/ai/_schema/ai-settings.ts";
import type { AiSettingsForm } from "@/app/(admin)/admin/integrations/ai/_schema/ai-settings.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { updateAiSettings } from "@/services/ai/api.ts";

export type AiSettingsArea = "key" | "settings";

export function useAiSettings(initialSettings: AiSettings) {
  const t = useMessages();
  const copy = useMessages().ai.admin;
  const mutation = useExclusiveMutation();
  const [settings, setSettings] = useState(initialSettings);
  const [form, setForm] = useState<AiSettingsForm>(() => formFor(initialSettings));
  const [feedback, setFeedback] = useState<AreaFeedback<AiSettingsArea>>();
  const [confirmingKeyDelete, setConfirmingKeyDelete] = useState(false);

  function update<Key extends keyof AiSettingsForm>(key: Key, value: AiSettingsForm[Key]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function save(area: AiSettingsArea, extra: Pick<AiSettingsUpdate, "apiKey" | "clearApiKey">, success: string) {
    const parsed = createAiSettingsSchema(t).safeParse(form);
    if (!parsed.success) {
      setFeedback({ area, error: true, text: parsed.error.issues[0]?.message ?? copy.checkInput });
      return;
    }
    const value = parsed.data;
    const willHaveKey = extra.clearApiKey === true ? false : extra.apiKey !== undefined || settings.hasApiKey;
    if (value.enabled && value.provider === "anthropic" && !willHaveKey) {
      setFeedback({ area, error: true, text: copy.anthropicNeedsKey });
      return;
    }
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await updateAiSettings(
          createBrowserApiClient(),
          settings.configVersion,
          {
            enabled: value.enabled,
            provider: value.provider,
            baseUrl: value.baseUrl.length === 0 ? null : value.baseUrl,
            model: value.model,
            maxOutputTokens: value.maxOutputTokens,
            requestsPerHour: value.requestsPerHour,
            tokensPerDay: value.tokensPerDay,
            inlineCompletionEnabled: value.inlineCompletionEnabled,
            ...extra
          },
          { csrfToken: readCsrfCredential() }
        );
        setSettings(result.data);
        setForm(formFor(result.data));
        setFeedback({ area, error: false, text: success });
      } catch (error) {
        setFeedback({ area, error: true, text: failure(error, copy) });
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
      void save("settings", {}, copy.settingsSaved);
    },
    saveKey: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const key = form.apiKey.trim();
      if (key.length === 0) {
        setFeedback({ area: "key", error: true, text: copy.enterNewKey });
        return;
      }
      void save("key", { apiKey: key }, copy.keyEncryptedSaved);
    },
    deleteKey: () => void save("key", { clearApiKey: true }, copy.keyDeleted)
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

function failure(error: unknown, copy: Messages["ai"]["admin"]): string {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") return copy.outcomeUnknown;
  if (error instanceof ApiError && error.status === 412) return copy.conflict;
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return copy.reauthenticate;
  if (error instanceof ApiError && error.status === 403) return copy.forbidden;
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) return copy.invalid;
  return copy.saveFailed;
}
