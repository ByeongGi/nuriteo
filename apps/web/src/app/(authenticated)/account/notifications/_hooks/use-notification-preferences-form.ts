"use client";

import { useState } from "react";

import { createNotificationPreferencesSchema } from "@/app/(authenticated)/account/notifications/_schema/notification-preferences.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import type { Messages } from "@/i18n/messages/index.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { updateNotificationPreferences } from "@/services/notifications/api.ts";

import type { NotificationPreferences } from "@nuriteo/api-client";
import type { FormEvent } from "react";

export function useNotificationPreferencesForm(initialPreferences: NotificationPreferences) {
  const t = useMessages();
  const m = t.accountPages.notificationPreferences;
  const mutation = useExclusiveMutation();
  const [preferences, setPreferences] = useState(initialPreferences);
  const [isEdited, setIsEdited] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly error: boolean; readonly text: string }>();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const parsed = createNotificationPreferencesSchema(t).safeParse({
      accountAccess: data.get("accountAccess") === "on",
      collaboration: data.get("collaboration") === "on",
      operations: data.get("operations") === "on",
      version: preferences.version
    });
    if (!parsed.success) {
      setFeedback({
        error: true,
        text: parsed.error.issues[0]?.message ?? m.saveFailed
      });
      return;
    }
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await updateNotificationPreferences(
          createBrowserApiClient(),
          parsed.data,
          { csrfToken: readCsrfCredential() }
        );
        setPreferences(result.data);
        setIsEdited(false);
        setFeedback({ error: false, text: m.saved });
      } catch (error) {
        setFeedback(preferenceFailure(error, m));
      }
    });
  }

  return {
    feedback,
    isEdited,
    isPending: mutation.isPending,
    markEdited: () => {
      setIsEdited(true);
      setFeedback(undefined);
    },
    preferences,
    save
  };
}

function preferenceFailure(error: unknown, m: Messages["accountPages"]["notificationPreferences"]): { readonly error: true; readonly text: string } {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") {
    return { error: true, text: m.outcomeUnknown };
  }
  if (error instanceof ApiError && (error.status === 412 || error.status === 428)) {
    return { error: true, text: m.conflict };
  }
  return { error: true, text: m.saveFailed };
}
