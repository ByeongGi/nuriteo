"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { createMfaPolicyDraftSchema, createMfaResetSearchSchema } from "@/app/(admin)/admin/_schema/mfa-policy.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { previewMfaPolicy, resetUserMfa, searchMfaResetTargets, updateMfaPolicy } from "@/services/mfa/api.ts";

import type { FormEvent } from "react";
import type { MfaPolicy, MfaPolicyImpact, MfaPolicyMode, MfaResetTarget } from "@nuriteo/api-client";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

export function useMfaPolicyEditor(initial: MfaPolicy) {
  const t = useMessages();
  const mfaCopy = t.admin.mfaPolicy.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [policy, setPolicy] = useState(initial);
  const [mode, setMode] = useState<MfaPolicyMode>(initial.mode);
  const [graceDays, setGraceDays] = useState(initial.gracePeriodDays);
  const [impact, setImpact] = useState<MfaPolicyImpact>();
  const [targets, setTargets] = useState<readonly MfaResetTarget[]>();
  const [selectedTarget, setSelectedTarget] = useState<MfaResetTarget>();
  const [feedback, setFeedback] = useState<{
    readonly error: boolean;
    readonly text: string;
    readonly reconcile?: boolean;
  }>();
  const previewIsCurrent =
    impact?.mode === mode && impact.gracePeriodDays === graceDays && impact.policyVersion === policy.version;

  function changeMode(nextMode: MfaPolicyMode) {
    setMode(nextMode);
    setImpact(undefined);
  }

  function changeGraceDays(nextValue: number | null) {
    if (nextValue !== null) setGraceDays(nextValue);
    setImpact(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = createMfaPolicyDraftSchema(t).safeParse({ mode, gracePeriodDays: graceDays });
    if (!parsed.success) {
      setFeedback({ error: true, text: parsed.error.issues[0]?.message ?? mfaCopy.unchanged });
      return;
    }
    if (!previewIsCurrent || impact === undefined) return;
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await updateMfaPolicy(
          createBrowserApiClient(),
          {
            mode: parsed.data.mode,
            gracePeriodDays: parsed.data.gracePeriodDays,
            version: policy.version,
            populationProof: impact.populationProof
          },
          { csrfToken: readCsrfCredential() }
        );
        setPolicy(result.data);
        setImpact(undefined);
        setFeedback({ error: false, text: mfaCopy.applied });
      } catch (error) {
        setImpact(undefined);
        setFeedback(policyFailure(error, mfaCopy));
      }
    });
  }

  async function preview() {
    const parsed = createMfaPolicyDraftSchema(t).safeParse({ mode, gracePeriodDays: graceDays });
    if (!parsed.success) {
      setFeedback({ error: true, text: parsed.error.issues[0]?.message ?? mfaCopy.unchanged });
      return;
    }
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await previewMfaPolicy(
          createBrowserApiClient(),
          { mode: parsed.data.mode, gracePeriodDays: parsed.data.gracePeriodDays, version: policy.version },
          { csrfToken: readCsrfCredential() }
        );
        setImpact(result.data);
      } catch (error) {
        setImpact(undefined);
        setFeedback(policyFailure(error, mfaCopy));
      }
    });
  }

  async function reset() {
    if (!selectedTarget) return;
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await resetUserMfa(createBrowserApiClient(), selectedTarget, { csrfToken: readCsrfCredential() });
        setTargets(undefined);
        setFeedback({ error: false, text: formatMessage(mfaCopy.resetDone, { name: selectedTarget.displayName }) });
      } catch (error) {
        setFeedback(resetFailure(error, mfaCopy));
      }
      setSelectedTarget(undefined);
    });
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = createMfaResetSearchSchema(t).safeParse({
      query: String(new FormData(event.currentTarget).get("query") ?? "")
    });
    if (!parsed.success) {
      setFeedback({ error: true, text: parsed.error.issues[0]?.message ?? mfaCopy.queryShort });
      return;
    }
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await searchMfaResetTargets(createBrowserApiClient(), parsed.data.query);
        setTargets(result.data);
      } catch (error) {
        setFeedback(resetFailure(error, mfaCopy));
      }
    });
  }

  return {
    changeGraceDays,
    changeMode,
    closeReset: () => setSelectedTarget(undefined),
    feedback,
    graceDays,
    impact,
    mode,
    mutation,
    policy,
    preview,
    previewIsCurrent,
    refresh: () => router.refresh(),
    reset,
    save,
    search,
    selectTarget: setSelectedTarget,
    selectedTarget,
    targets
  };
}

function policyFailure(
  error: unknown,
  mfaCopy: Messages["admin"]["mfaPolicy"]["hook"]
): { readonly error: true; readonly text: string; readonly reconcile?: boolean } {
  if (error instanceof ApiError && (error.status === 412 || error.status === 428))
    return { error: true, text: mfaCopy.conflict, reconcile: true };
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED")
    return { error: true, text: mfaCopy.reauthPolicy };
  if (error instanceof ApiError && error.status === 403) return { error: true, text: mfaCopy.forbiddenPolicy };
  return { error: true, text: mfaCopy.unchanged };
}

function resetFailure(
  error: unknown,
  mfaCopy: Messages["admin"]["mfaPolicy"]["hook"]
): { readonly error: true; readonly text: string } {
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED")
    return { error: true, text: mfaCopy.reauth };
  if (error instanceof ApiError && error.status === 403) return { error: true, text: mfaCopy.forbiddenReset };
  if (error instanceof ApiError && (error.status === 409 || error.status === 412))
    return { error: true, text: mfaCopy.changedUser };
  return { error: true, text: mfaCopy.failed };
}
