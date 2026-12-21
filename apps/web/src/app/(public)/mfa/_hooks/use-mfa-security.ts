"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import {
  createMfaChallengeCodeSchema,
  createMfaEnrollmentCodeSchema,
  createMfaRecoveryCodeSchema
} from "@/app/(public)/mfa/_schema/mfa.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";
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

type MfaMessages = Messages["publicPages"]["mfa"];

export function useMfaSecurity({ finishedHref }: { readonly finishedHref?: string } = {}) {
  const t = useMessages();
  const m = t.publicPages.mfa;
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
        setMessage(mfaFailure(error, m));
      }
    });
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (enrollment === undefined) return;
    const form = new FormData(event.currentTarget);
    const parsed = createMfaEnrollmentCodeSchema(t).safeParse({ code: String(form.get("code") ?? "") });
    if (!parsed.success) {
      setMessage({ tone: "error", text: parsed.error.issues[0]?.message ?? m.codeMismatch });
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
        setMessage({ tone: "success", text: m.appConnected });
      } catch (error) {
        settle(operation, error);
        setMessage(mfaFailure(error, m));
      }
    });
  }

  async function copyRecoveryCodes() {
    if (recoveryCodes === undefined) return;
    try {
      await navigator.clipboard.writeText(recoveryCodes.join("\n"));
      setCopiedRecoveryCodes(true);
      setMessage({ tone: "success", text: m.codesCopied });
    } catch {
      setMessage({ tone: "error", text: m.copyBlocked });
    }
  }

  async function finishRecoveryConfirmation() {
    if (!copiedRecoveryCodes) return;
    if (finishedHref === undefined) {
      setRecoveryCodes(undefined);
      setMessage({ tone: "success", text: m.turnedOn });
    } else {
      router.replace(finishedHref);
    }
    router.refresh();
  }

  async function submitCode(event: FormEvent<HTMLFormElement>, recovery: boolean) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = (recovery ? createMfaRecoveryCodeSchema(t) : createMfaChallengeCodeSchema(t)).safeParse({
      code: String(form.get("code") ?? "")
    });
    if (!parsed.success) {
      setMessage({ tone: "error", text: parsed.error.issues[0]?.message ?? m.codeMismatch });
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
            ? m.verifiedWithRecovery
            : m.verified
        });
        router.refresh();
      } catch (error) {
        settle(operation, error);
        setMessage(mfaFailure(error, m));
      }
    });
  }

  async function disable() {
    await mutation.run(async () => {
      try {
        await disableMfa(createBrowserApiClient(), { csrfToken: readCsrfCredential() });
        setConfirmingDisable(false);
        setMessage({ tone: "success", text: m.turnedOff });
        router.refresh();
      } catch (error) {
        setConfirmingDisable(false);
        setMessage(mfaFailure(error, m));
      }
    });
  }

  async function signOut() {
    await mutation.run(async () => {
      try {
        await deleteSession(createBrowserApiClient(), { csrfToken: readCsrfCredential() });
        window.location.assign("/sign-in");
      } catch (error) {
        setMessage(mfaFailure(error, m));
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

function mfaFailure(error: unknown, m: MfaMessages): { readonly tone: "error"; readonly text: string } {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") return { tone: "error", text: m.outcomeUnknown };
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return { tone: "error", text: m.reauthenticate };
  if (error instanceof ApiError && error.status === 403) return { tone: "error", text: m.policyForbids };
  if (error instanceof ApiError && error.status === 401) return { tone: "error", text: m.codeMismatch };
  if (error instanceof ApiError && (error.status === 409 || error.status === 412)) return { tone: "error", text: m.changedElsewhere };
  return { tone: "error", text: m.serverFailed };
}
