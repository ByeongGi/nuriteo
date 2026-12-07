"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import {
  mfaChallengeCodeSchema,
  mfaEnrollmentCodeSchema,
  mfaRecoveryCodeSchema
} from "@/app/(public)/mfa/_schema/mfa.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import {
  beginMfaEnrollment,
  challengeMfa,
  confirmMfaEnrollment,
  disableMfa,
  recoverMfa
} from "@/services/mfa/api.ts";
import { deleteSession } from "@/services/session/api.ts";

import type { MfaEnrollmentStart } from "@nuriteo/api-client";
import type { FormEvent } from "react";

const codeMismatch = "코드가 일치하지 않습니다. 새 코드를 기다리거나 사용하지 않은 복구 코드를 입력하세요.";

export function useMfaSecurity({ finishedHref }: { readonly finishedHref?: string } = {}) {
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [enrollment, setEnrollment] = useState<MfaEnrollmentStart>();
  const [recoveryCodes, setRecoveryCodes] = useState<readonly string[]>();
  const [copiedRecoveryCodes, setCopiedRecoveryCodes] = useState(false);
  const [message, setMessage] = useState<{ readonly tone: "error" | "success"; readonly text: string }>();
  const [confirmingDisable, setConfirmingDisable] = useState(false);
  const idempotencyKeys = useRef(new Map<string, string>());

  function mutationOptions(operation: string) {
    let idempotencyKey = idempotencyKeys.current.get(operation);
    if (idempotencyKey === undefined) {
      idempotencyKey = crypto.randomUUID();
      idempotencyKeys.current.set(operation, idempotencyKey);
    }
    return { csrfToken: readCsrfCredential(), idempotencyKey };
  }

  function settle(operation: string, error?: unknown) {
    if (!(error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN")) {
      idempotencyKeys.current.delete(operation);
    }
  }

  async function begin() {
    await mutation.run(async () => {
      setMessage(undefined);
      const operation = "begin";
      try {
        const result = await beginMfaEnrollment(createBrowserApiClient(), mutationOptions(operation));
        settle(operation);
        setEnrollment(result.data);
      } catch (error) {
        settle(operation, error);
        setMessage(mfaFailure(error));
      }
    });
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (enrollment === undefined) return;
    const form = new FormData(event.currentTarget);
    const parsed = mfaEnrollmentCodeSchema.safeParse({ code: String(form.get("code") ?? "") });
    if (!parsed.success) {
      setMessage({ tone: "error", text: parsed.error.issues[0]?.message ?? codeMismatch });
      return;
    }
    const code = parsed.data.code;
    const operation = `confirm:${enrollment.credentialId}:${code}`;
    await mutation.run(async () => {
      try {
        const result = await confirmMfaEnrollment(
          createBrowserApiClient(),
          { credentialId: enrollment.credentialId, code },
          mutationOptions(operation)
        );
        settle(operation);
        setEnrollment(undefined);
        setRecoveryCodes(result.data.recoveryCodes);
        setCopiedRecoveryCodes(false);
        setMessage({ tone: "success", text: "인증 앱을 연결했습니다. 마지막으로 복구 코드를 저장하세요." });
      } catch (error) {
        settle(operation, error);
        setMessage(mfaFailure(error));
      }
    });
  }

  async function copyRecoveryCodes() {
    if (recoveryCodes === undefined) return;
    try {
      await navigator.clipboard.writeText(recoveryCodes.join("\n"));
      setCopiedRecoveryCodes(true);
      setMessage({ tone: "success", text: "복구 코드를 복사했습니다. 안전한 곳에 붙여 넣었는지 확인하세요." });
    } catch {
      setMessage({ tone: "error", text: "브라우저가 자동 복사를 허용하지 않았습니다. 코드를 직접 선택해 저장한 뒤 아래 항목을 선택하세요." });
    }
  }

  async function finishRecoveryConfirmation() {
    if (!copiedRecoveryCodes) return;
    if (finishedHref === undefined) {
      setRecoveryCodes(undefined);
      setMessage({ tone: "success", text: "2단계 인증을 켰습니다." });
    } else {
      router.replace(finishedHref);
    }
    router.refresh();
  }

  async function submitCode(event: FormEvent<HTMLFormElement>, recovery: boolean) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = (recovery ? mfaRecoveryCodeSchema : mfaChallengeCodeSchema).safeParse({
      code: String(form.get("code") ?? "")
    });
    if (!parsed.success) {
      setMessage({ tone: "error", text: parsed.error.issues[0]?.message ?? codeMismatch });
      return;
    }
    const code = parsed.data.code;
    const operation = `${recovery ? "recovery" : "challenge"}:${code}`;
    await mutation.run(async () => {
      setMessage(undefined);
      try {
        const client = createBrowserApiClient();
        const options = mutationOptions(operation);
        if (recovery) await recoverMfa(client, code, options);
        else await challengeMfa(client, code, options);
        settle(operation);
        setMessage({
          tone: "success",
          text: recovery
            ? "복구 코드로 확인했습니다. 다른 기기에서는 로그아웃되었습니다. 중요한 변경에는 다시 인증해야 합니다."
            : "본인 확인을 마쳤습니다. 하던 작업을 계속하세요."
        });
        router.refresh();
      } catch (error) {
        settle(operation, error);
        setMessage(mfaFailure(error));
      }
    });
  }

  async function disable() {
    await mutation.run(async () => {
      try {
        await disableMfa(createBrowserApiClient(), { csrfToken: readCsrfCredential() });
        setConfirmingDisable(false);
        setMessage({ tone: "success", text: "2단계 인증을 끄고 다른 기기에서 로그아웃했습니다." });
        router.refresh();
      } catch (error) {
        setConfirmingDisable(false);
        setMessage(mfaFailure(error));
      }
    });
  }

  async function signOut() {
    await mutation.run(async () => {
      try {
        await deleteSession(createBrowserApiClient(), { csrfToken: readCsrfCredential() });
        window.location.assign("/sign-in");
      } catch (error) {
        setMessage(mfaFailure(error));
      }
    });
  }

  return {
    begin,
    confirmingDisable,
    confirm,
    copiedRecoveryCodes,
    copyRecoveryCodes,
    disable,
    enrollment,
    finishRecoveryConfirmation,
    isPending: mutation.isPending,
    message,
    recoveryCodes,
    setConfirmingDisable,
    setCopiedRecoveryCodes,
    signOut,
    submitCode
  };
}

function mfaFailure(error: unknown): { readonly tone: "error"; readonly text: string } {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") return { tone: "error", text: "서버에 반영되었을 수 있습니다. 같은 버튼을 다시 누르면 결과를 이어서 확인할 수 있습니다." };
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return { tone: "error", text: "보안을 위해 다시 로그인한 뒤 시도하세요." };
  if (error instanceof ApiError && error.status === 403) return { tone: "error", text: "관리자가 정한 정책 때문에 바꿀 수 없습니다." };
  if (error instanceof ApiError && error.status === 401) return { tone: "error", text: "코드가 일치하지 않습니다. 새 코드를 기다리거나 사용하지 않은 복구 코드를 입력하세요." };
  if (error instanceof ApiError && (error.status === 409 || error.status === 412)) return { tone: "error", text: "다른 곳에서 2단계 인증 설정이 바뀌었습니다. 페이지를 새로고침한 뒤 다시 시도하세요." };
  return { tone: "error", text: "서버 문제로 완료하지 못했습니다. 잠시 후 다시 시도하세요." };
}
