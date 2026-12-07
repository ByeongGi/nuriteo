"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { mfaPolicyDraftSchema, mfaResetSearchSchema } from "@/app/(admin)/admin/_schema/mfa-policy.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { previewMfaPolicy, resetUserMfa, searchMfaResetTargets, updateMfaPolicy } from "@/services/mfa/api.ts";

import type { FormEvent } from "react";
import type { MfaPolicy, MfaPolicyImpact, MfaPolicyMode, MfaResetTarget } from "@nuriteo/api-client";

export function useMfaPolicyEditor(initial: MfaPolicy) {
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [policy, setPolicy] = useState(initial);
  const [mode, setMode] = useState<MfaPolicyMode>(initial.mode);
  const [graceDays, setGraceDays] = useState(initial.gracePeriodDays);
  const [impact, setImpact] = useState<MfaPolicyImpact>();
  const [targets, setTargets] = useState<readonly MfaResetTarget[]>();
  const [selectedTarget, setSelectedTarget] = useState<MfaResetTarget>();
  const [feedback, setFeedback] = useState<{ readonly error: boolean; readonly text: string; readonly reconcile?: boolean }>();
  const previewIsCurrent = impact?.mode === mode && impact.gracePeriodDays === graceDays && impact.policyVersion === policy.version;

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
    const parsed = mfaPolicyDraftSchema.safeParse({ mode, gracePeriodDays: graceDays });
    if (!parsed.success) {
      setFeedback({ error: true, text: parsed.error.issues[0]?.message ?? "변경하지 못했습니다. 기존 정책은 그대로 유지됩니다." });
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
        setFeedback({ error: false, text: "2단계 인증 정책을 적용하고 등록 기한을 조정했습니다." });
      } catch (error) {
        setImpact(undefined);
        setFeedback(policyFailure(error));
      }
    });
  }

  async function preview() {
    const parsed = mfaPolicyDraftSchema.safeParse({ mode, gracePeriodDays: graceDays });
    if (!parsed.success) {
      setFeedback({ error: true, text: parsed.error.issues[0]?.message ?? "변경하지 못했습니다. 기존 정책은 그대로 유지됩니다." });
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
        setFeedback(policyFailure(error));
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
        setFeedback({ error: false, text: `${selectedTarget.displayName}님의 2단계 인증과 세션을 초기화했습니다. 비밀번호로 로그인한 뒤 2단계 인증을 다시 등록하도록 알려 주세요.` });
      } catch (error) {
        setFeedback(resetFailure(error));
      }
      setSelectedTarget(undefined);
    });
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = mfaResetSearchSchema.safeParse({ query: String(new FormData(event.currentTarget).get("query") ?? "") });
    if (!parsed.success) {
      setFeedback({ error: true, text: parsed.error.issues[0]?.message ?? "두 글자 이상 입력하세요." });
      return;
    }
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await searchMfaResetTargets(createBrowserApiClient(), parsed.data.query);
        setTargets(result.data);
      } catch (error) {
        setFeedback(resetFailure(error));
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

function policyFailure(error: unknown): { readonly error: true; readonly text: string; readonly reconcile?: boolean } {
  if (error instanceof ApiError && (error.status === 412 || error.status === 428)) return { error: true, text: "그사이 정책이나 사용자가 바뀌었거나, 2단계 인증을 등록한 활성 로컬 관리자가 없습니다. 정책은 바뀌지 않았습니다. 새로 고친 뒤 영향을 다시 검토하세요.", reconcile: true };
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return { error: true, text: "보안을 위해 다시 로그인한 뒤 정책 변경을 다시 시도하세요." };
  if (error instanceof ApiError && error.status === 403) return { error: true, text: "정책을 변경할 관리자 권한이 없습니다." };
  return { error: true, text: "변경하지 못했습니다. 기존 정책은 그대로 유지됩니다." };
}

function resetFailure(error: unknown): { readonly error: true; readonly text: string } {
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return { error: true, text: "보안을 위해 다시 로그인한 뒤 다시 시도하세요." };
  if (error instanceof ApiError && error.status === 403) return { error: true, text: "이 사용자를 초기화할 수 없습니다. 관리자 권한이 있는지, 2단계 인증을 등록한 마지막 관리자가 아닌지 확인하세요." };
  if (error instanceof ApiError && (error.status === 409 || error.status === 412)) return { error: true, text: "그사이 사용자의 인증 정보가 바뀌었습니다. 다시 검색한 뒤 시도하세요." };
  return { error: true, text: "처리하지 못했습니다. 잠시 후 다시 시도하세요." };
}
