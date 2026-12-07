"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import type { AdminMaintenanceStatus } from "@/app/(admin)/admin/operations/maintenance/_utils/maintenance-model.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";

type Feedback = { readonly error: boolean; readonly text: string };

export function useMaintenanceConsole(initial: AdminMaintenanceStatus) {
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
            ? "점검 모드를 켰습니다. 작업을 마치면 이 화면에서 다시 끄세요."
            : "점검 모드를 껐습니다. 이제 모든 사용자가 다시 저장할 수 있습니다."
        });
        router.refresh();
      } catch (error) {
        setFeedback({ error: true, text: maintenanceError(error) });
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

function maintenanceError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "REAUTHENTICATION_REQUIRED") return "보안을 위해 다시 로그인한 뒤 점검 모드를 변경하세요.";
    if (error.status === 403) return "점검 모드를 변경할 권한이 없습니다.";
    if (error.status === 504) return "진행 중인 저장이 제한 시간 안에 끝나지 않았습니다. 안전을 위해 새 저장은 계속 막혀 있습니다. 현재 상태를 확인하세요.";
    if (error.code === "COMMIT_OUTCOME_UNKNOWN") return "변경됐는지 확인할 수 없습니다. 현재 상태를 확인한 뒤 다시 시도하세요.";
  }
  return "점검 모드를 변경하지 못했습니다. 현재 상태를 확인한 뒤 다시 시도하세요.";
}
