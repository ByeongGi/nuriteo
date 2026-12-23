"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { parseSettingDraft } from "@/app/(admin)/admin/system/settings/_schema/admin-setting.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { previewAdminPolicyChange, updateAdminSetting } from "@/services/admin/api.ts";
import { ApiError } from "@/services/http/api.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

import type { ChangeEvent, FormEvent } from "react";
import type { AdminPolicyImpact, AdminSetting, AdminSettingValue, AdminStatus } from "@nuriteo/api-client";

export function useAdminSettings(status: AdminStatus, initialCategory: string) {
  const [restartRequired, setRestartRequired] = useState(status.restartRequired);
  const [category, setCategory] = useState(initialCategory);
  const [query, setQuery] = useState("");

  return {
    category,
    onCategory: (next: string) => {
      setCategory(next);
      setQuery("");
      window.history.replaceState(null, "", `?category=${encodeURIComponent(next)}`);
    },
    onQueryChange: (event: ChangeEvent<HTMLInputElement>) => setQuery(event.currentTarget.value),
    onRestartRequired: () => setRestartRequired(true),
    query,
    restartRequired
  };
}

export function useSettingEditor({
  initial,
  label,
  onRestartRequired
}: {
  readonly initial: AdminSetting;
  readonly label: string;
  readonly onRestartRequired: () => void;
}) {
  const t = useMessages();
  const copy = t.admin.settings.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [setting, setSetting] = useState(initial);
  const [draft, setDraft] = useState(settingValueToDraft(initial.value));
  const [unlimited, setUnlimited] = useState(initial.value === null);
  const [impact, setImpact] = useState<{ readonly signature: string; readonly value: AdminPolicyImpact }>();
  const [feedback, setFeedback] = useState<{ message: string; reconcile: boolean; tone: "error" | "success" }>();

  async function preview(value: AdminSettingValue) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await previewAdminPolicyChange(createBrowserApiClient(), setting.key, value, {
          csrfToken: readCsrfCredential()
        });
        setImpact({ signature: valueSignature(value), value: result.data });
      } catch (error) {
        setImpact(undefined);
        setFeedback(settingFailure(error, t));
      }
    });
  }

  async function review() {
    try {
      await preview(parseSettingDraft(setting.constraint, draft, unlimited, t));
    } catch (error) {
      setFeedback(settingFailure(error, t));
    }
  }

  async function resetDefault() {
    const value = setting.defaultValue;
    setDraft(settingValueToDraft(value));
    setUnlimited(value === null);
    setImpact(undefined);
    await preview(value);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const value = parseSettingDraft(setting.constraint, draft, unlimited, t);
        if (impact?.signature !== valueSignature(value)) {
          setFeedback({
            message: copy.reviewFirst,
            reconcile: false,
            tone: "error"
          });
          return;
        }
        const result = await updateAdminSetting(
          createBrowserApiClient(),
          { key: setting.key, value, version: setting.version },
          { csrfToken: readCsrfCredential() }
        );
        setSetting(result.data);
        setDraft(settingValueToDraft(result.data.value));
        setUnlimited(result.data.value === null);
        setImpact(undefined);
        if (result.data.applyMode === "server_restart") onRestartRequired();
        setFeedback({
          message: `${formatMessage(copy.saved, { label })}${result.data.applyMode === "server_restart" ? copy.restartNote : ""}`,
          reconcile: false,
          tone: "success"
        });
      } catch (error) {
        setFeedback(settingFailure(error, t));
      }
    });
  }

  function discard() {
    setDraft(settingValueToDraft(setting.value));
    setUnlimited(setting.value === null);
    setImpact(undefined);
    setFeedback(undefined);
  }

  const edited = draft !== settingValueToDraft(setting.value) || unlimited !== (setting.value === null);
  const differsFromDefault =
    draft !== settingValueToDraft(setting.defaultValue) || unlimited !== (setting.defaultValue === null);

  return {
    differsFromDefault,
    discard,
    draft,
    edited,
    feedback,
    impact,
    mutation,
    onDraft: (value: string) => {
      setDraft(value);
      setImpact(undefined);
      setFeedback(undefined);
    },
    onUnlimited: (value: boolean) => {
      setUnlimited(value);
      setImpact(undefined);
      setFeedback(undefined);
    },
    refresh: () => router.refresh(),
    resetDefault,
    review,
    setting,
    submit,
    unlimited
  };
}

function settingValueToDraft(value: AdminSettingValue): string {
  return value === null ? "" : String(value);
}

function valueSignature(value: AdminSettingValue): string {
  return JSON.stringify(value);
}

function settingFailure(error: unknown, t: Messages): { message: string; reconcile: boolean; tone: "error" } {
  const copy = t.admin.settings.hook;
  if (error instanceof ApiError) {
    if (error.status === 412 || error.status === 428) {
      return {
        message: copy.conflict,
        reconcile: true,
        tone: "error"
      };
    }
    if (error.code === "REAUTHENTICATION_REQUIRED") {
      return {
        message: copy.reauth,
        reconcile: false,
        tone: "error"
      };
    }
    if (error.status === 403) {
      return {
        message: copy.forbidden,
        reconcile: false,
        tone: "error"
      };
    }
    if (error.status === 400 || error.status === 422) {
      return {
        message: copy.invalid,
        reconcile: false,
        tone: "error"
      };
    }
  }
  return {
    message: error instanceof TypeError ? error.message : copy.unknown,
    reconcile: false,
    tone: "error"
  };
}
