"use client";

import { useState } from "react";

import { createBackupPolicySchema } from "@/app/(admin)/admin/operations/backups/_schema/backup-policy.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import {
  enqueueAdminBackupOperation,
  listAdminBackupOperations,
  updateAdminBackupPolicy
} from "@/services/admin/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { FormEvent } from "react";
import type {
  AdminBackupConsole as BackupState,
  AdminBackupOperationCollection,
  AdminBackupOperationKind,
  AdminBackupPolicyUpdate
} from "@nuriteo/api-client";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import { ko } from "#src/i18n/messages/ko.ts";

export function useRetentionField(value: number | null) {
  const [lastFiniteValue, setLastFiniteValue] = useState(value ?? 1);
  function changeFinite(nextValue: number, update: (value: number) => void) {
    setLastFiniteValue(nextValue);
    update(nextValue);
  }
  return { changeFinite, lastFiniteValue };
}

export function useBackupConsole(initial: BackupState, initialOperations: AdminBackupOperationCollection) {
  const t = useMessages();
  const mutation = useExclusiveMutation();
  const [state, setState] = useState(initial);
  const [draft, setDraft] = useState<AdminBackupPolicyUpdate>(initial.policy);
  const [feedback, setFeedback] = useState<{ readonly error: boolean; readonly text: string }>();
  const [operationPages, setOperationPages] = useState<readonly AdminBackupOperationCollection[]>([initialOperations]);
  const [operationPageIndex, setOperationPageIndex] = useState(0);
  const [operationPageLoading, setOperationPageLoading] = useState(false);
  const operationPage = operationPages[operationPageIndex] ?? initialOperations;

  async function nextOperationPage() {
    if (operationPageIndex < operationPages.length - 1) {
      setOperationPageIndex((current) => current + 1);
      return;
    }
    if (operationPage.nextCursor === null || operationPageLoading) return;
    setOperationPageLoading(true);
    setFeedback(undefined);
    try {
      const result = await listAdminBackupOperations(createBrowserApiClient(), {
        cursor: operationPage.nextCursor,
        limit: 25
      });
      setOperationPages((current) => [...current, result.data]);
      setOperationPageIndex((current) => current + 1);
    } catch (error) {
      setFeedback({ error: true, text: backupError(error, t) });
    } finally {
      setOperationPageLoading(false);
    }
  }

  async function savePolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = createBackupPolicySchema(t).safeParse(draft);
    if (!parsed.success) {
      setFeedback({ error: true, text: parsed.error.issues[0]?.message ?? t.admin.backups.invalidPolicy });
      return;
    }
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await updateAdminBackupPolicy(createBrowserApiClient(), draft, {
          headers: {
            "if-match": `"backup-policy-v${state.policy.version}"`,
            "x-csrf-token": readCsrfCredential()
          }
        });
        setState(result.data);
        setDraft(result.data.policy);
        setFeedback({ error: false, text: t.admin.backups.hook.saved });
      } catch (error) {
        setFeedback({ error: true, text: backupError(error, t) });
      }
    });
  }

  async function run(kind: AdminBackupOperationKind, backupId: string | null = null) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await enqueueAdminBackupOperation(
          createBrowserApiClient(),
          { kind, backupId },
          { headers: { "x-csrf-token": readCsrfCredential() } }
        );
        setState(result.data);
        setOperationPages((current) => withLatestOperations(current, result.data.operations));
        setOperationPageIndex(0);
        setFeedback({
          error: false,
          text: formatMessage(t.admin.backups.hook.queued, { action: backupActionLabel(kind, t) })
        });
      } catch (error) {
        setFeedback({ error: true, text: backupError(error, t) });
      }
    });
  }

  return {
    draft,
    feedback,
    isEdited: JSON.stringify(draft) !== JSON.stringify(state.policy),
    mutation,
    nextOperationPage,
    operationPage,
    operationPageIndex,
    operationPageLoading,
    operationPages,
    previousOperationPage: () => setOperationPageIndex((current) => Math.max(0, current - 1)),
    run,
    savePolicy,
    setDraft,
    state
  };
}

function withLatestOperations(
  pages: readonly AdminBackupOperationCollection[],
  latest: AdminBackupOperationCollection["items"]
): readonly AdminBackupOperationCollection[] {
  const known = new Set(pages.flatMap((page) => page.items.map((operation) => operation.id)));
  const updates = new Map(latest.map((operation) => [operation.id, operation]));
  const added = latest.filter((operation) => !known.has(operation.id));
  return pages.map((page, index) => ({
    ...page,
    items: [...(index === 0 ? added : []), ...page.items.map((operation) => updates.get(operation.id) ?? operation)]
  }));
}

export function backupActionLabel(kind: AdminBackupOperationKind, t: Pick<Messages, "admin"> = ko) {
  return t.admin.backups.actions[kind];
}

function backupError(error: unknown, t: Pick<Messages, "admin">) {
  const backupCopy = t.admin.backups.hook;
  if (error instanceof ApiError) {
    if (error.code === "REAUTHENTICATION_REQUIRED") return backupCopy.reauth;
    if (error.status === 403) return backupCopy.forbidden;
    if (error.status === 409) return backupCopy.busy;
    if (error.status === 412) return backupCopy.conflict;
    if (error.status === 422) return t.admin.backups.invalidPolicy;
  }
  return backupCopy.failed;
}
