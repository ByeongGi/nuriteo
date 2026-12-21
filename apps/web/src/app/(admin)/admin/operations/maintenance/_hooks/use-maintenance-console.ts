"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import type { AdminMaintenanceStatus } from "@/app/(admin)/admin/operations/maintenance/_utils/maintenance-model.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

type Feedback = { readonly error: boolean; readonly text: string };

export function useMaintenanceConsole(initial: AdminMaintenanceStatus) {
  const maintenanceCopy = useMessages().admin.maintenance.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [status, setStatus] = useState(initial);
  const [confirming, setConfirming] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>();

  async function update(nextEnabled: boolean) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const response = await createBrowserApiClient().put<AdminMaintenanceStatus>(
          "/admin/maintenance",
          { enabled: nextEnabled },
          { headers: { "x-csrf-token": readCsrfCredential() }, timeoutMs: 35_000 }
        );
        setStatus(response.data);
        setFeedback({
          error: false,
          text: nextEnabled
            ? maintenanceCopy.enabled
            : maintenanceCopy.disabled
        });
        router.refresh();
      } catch (error) {
        setFeedback({ error: true, text: maintenanceError(error, maintenanceCopy) });
      } finally {
        setConfirming(false);
      }
    });
  }

  return {
    closeConfirmation: () => setConfirming(false),
    confirming,
    feedback,
    mutation,
    openConfirmation: () => setConfirming(true),
    reload: () => window.location.reload(),
    status,
    update
  };
}

function maintenanceError(error: unknown, maintenanceCopy: Messages["admin"]["maintenance"]["hook"]): string {
  if (error instanceof ApiError) {
    if (error.code === "REAUTHENTICATION_REQUIRED") return maintenanceCopy.reauth;
    if (error.status === 403) return maintenanceCopy.forbidden;
    if (error.status === 504) return maintenanceCopy.timeout;
    if (error.code === "COMMIT_OUTCOME_UNKNOWN") return maintenanceCopy.unknown;
  }
  return maintenanceCopy.failed;
}
