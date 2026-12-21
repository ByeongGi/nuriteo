"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { useMessages } from "@/i18n/i18n-provider.tsx";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { deleteSession } from "@/services/session/api.ts";

export function useLogoutButton() {
  const router = useRouter();
  const t = useMessages();
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<string>();

  async function logout() {
    if (isPending) return;
    setError(undefined);
    setIsPending(true);
    try {
      await deleteSession(createBrowserApiClient(), {
        csrfToken: readCsrfCredential()
      });
      router.replace("/sign-in");
      router.refresh();
    } catch {
      setError(t.accountMenu.signOutFailed);
      setIsPending(false);
    }
  }

  return { error, isPending, logout };
}
