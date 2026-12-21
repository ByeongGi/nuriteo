"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { projectError } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";

import type { CollaborationOperation } from "@/lib/api/browser-security.ts";

/** Runs one Project change at a time and keeps what the person needs to recover from a failure. */
export function useProjectMutation() {
  const t = useMessages();
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();
  const [needsReconciliation, setNeedsReconciliation] = useState(false);

  async function mutate(operation: CollaborationOperation, action: () => Promise<void>) {
    await mutation.run(async () => {
      setError(undefined);
      setNeedsReconciliation(false);
      try {
        await action();
      } catch (cause) {
        const failure = projectError(cause, operation, t);
        setError(failure.message);
        setNeedsReconciliation(failure.reconcile);
      }
    });
  }

  function reject(message: string | undefined) {
    setError(message ?? t.projectPanels.common.checkInput);
    setNeedsReconciliation(false);
  }

  function reconcile() {
    setError(undefined);
    setNeedsReconciliation(false);
    router.refresh();
  }

  return { error, isPending: mutation.isPending, mutate, needsReconciliation, reconcile, reject };
}
