"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { getAdminUpdateHistory } from "@/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";

import type {
  AdminUpdateHistory,
  AdminUpdateReadiness
} from "@/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

export function useUpdateReadinessConsole(readiness: AdminUpdateReadiness) {
  const hookCopy = useMessages().admin.updates.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  async function approve() {
    await mutation.run(async () => {
      setError(undefined);
      setNotice(undefined);
      try {
        await createBrowserApiClient().post(
          "/admin/updates/approval",
          { targetRelease: readiness.targetRelease, acknowledged: true },
          { headers: { "x-csrf-token": readCsrfCredential() } }
        );
        setNotice(hookCopy.approved);
        router.refresh();
      } catch (cause) {
        setError(approvalError(cause, hookCopy));
      } finally {
        setConfirming(false);
      }
    });
  }

  return {
    approve,
    closeConfirmation: () => setConfirming(false),
    confirming,
    error,
    mutation,
    notice,
    openConfirmation: () => setConfirming(true)
  };
}

export function useUpdateApprovalHistory(history: AdminUpdateHistory) {
  const hookCopy = useMessages().admin.updates.hook;
  const [pages, setPages] = useState<readonly AdminUpdateHistory[]>([history]);
  const [pageIndex, setPageIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState<string>();
  const page = pages[pageIndex] ?? history;

  async function nextPage() {
    if (pageIndex < pages.length - 1) {
      setPageIndex((current) => current + 1);
      return;
    }
    if (page.nextCursor === null || loading) return;
    setLoading(true);
    setPageError(undefined);
    try {
      const next = await getAdminUpdateHistory(createBrowserApiClient(), { cursor: page.nextCursor, limit: 25 });
      setPages((current) => [...current, next]);
      setPageIndex((current) => current + 1);
    } catch {
      setPageError(hookCopy.nextPageFailed);
    } finally {
      setLoading(false);
    }
  }

  function previousPage() {
    setPageIndex((current) => Math.max(0, current - 1));
  }

  return { loading, nextPage, page, pageError, pageIndex, pages, previousPage };
}

function approvalError(error: unknown, hookCopy: Messages["admin"]["updates"]["hook"]): string {
  if (error instanceof ApiError) {
    if (error.code === "REAUTHENTICATION_REQUIRED") {
      return hookCopy.reauth;
    }
    if (error.status === 403) {
      return hookCopy.forbidden;
    }
    if (error.status === 409) {
      return hookCopy.changed;
    }
    if (error.code === "COMMIT_OUTCOME_UNKNOWN") {
      return hookCopy.unknown;
    }
  }
  return hookCopy.failed;
}
