"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { projectError } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";

import type { CollaborationOperation } from "@/lib/api/browser-security.ts";

/** Runs one Project change at a time and keeps what the person needs to recover from a failure. */
export function useProjectMutation() {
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
        const failure = projectError(cause, operation);
        setError(failure.message);
        setNeedsReconciliation(failure.reconcile);
      }
    });
  }

  function reject(message: string | undefined) {
    setError(message ?? "입력값을 확인하세요.");
    setNeedsReconciliation(false);
  }

  function reconcile() {
    setError(undefined);
    setNeedsReconciliation(false);
    router.refresh();
  }

  return { error, isPending: mutation.isPending, mutate, needsReconciliation, reconcile, reject };
}
