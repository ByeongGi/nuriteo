"use client";

import { useDeferredValue, useMemo, useState } from "react";

import { calculateExpiryDays } from "@/app/(authenticated)/account/tokens/_hooks/use-token-issue-form.ts";
import {
  accessTokenScopes,
  createIssueAccessTokenSchema
} from "@/app/(authenticated)/account/tokens/_schema/access-token.ts";
import { formatMessage } from "@/i18n/format.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import type { Messages } from "@/i18n/messages/index.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { issueAccessToken, revokeAccessToken, rotateAccessToken } from "@/services/access-tokens/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { AccessToken, AccessTokenTarget, IssuedAccessToken } from "@nuriteo/api-client";
import type { FormEvent } from "react";

type PendingTokenAction = Readonly<{
  action: "revoke" | "rotate";
  token: AccessToken;
}>;

export function useAccessTokenConsole(initialTokens: readonly AccessToken[], target: AccessTokenTarget) {
  const t = useMessages();
  const m = t.accountPages.tokens;
  const mutation = useExclusiveMutation();
  const [tokens, setTokens] = useState(initialTokens);
  const [issued, setIssued] = useState<IssuedAccessToken>();
  const [isIssuing, setIsIssuing] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingTokenAction>();
  const [feedback, setFeedback] = useState<{ readonly error: boolean; readonly text: string }>();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [statusFilter, setStatusFilter] = useState<"all" | AccessToken["status"]>("all");
  const normalizedQuery = deferredQuery.trim().toLocaleLowerCase("ko-KR");
  const visibleTokens = useMemo(
    () =>
      tokens.filter(
        (token) =>
          (statusFilter === "all" || token.status === statusFilter) &&
          (normalizedQuery === "" ||
            `${token.name} ${token.prefix} ${token.scopes.join(" ")}`
              .toLocaleLowerCase("ko-KR")
              .includes(normalizedQuery))
      ),
    [normalizedQuery, statusFilter, tokens]
  );
  const activeTokens = useMemo(() => tokens.filter((token) => token.status === "active"), [tokens]);

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const scopes = accessTokenScopes.filter((scope) => data.getAll("scope").includes(scope));
    const selectedExpiryDays = calculateExpiryDays(String(data.get("expiresOn") ?? ""));
    const parsed = createIssueAccessTokenSchema(t).safeParse({
      name: String(data.get("name") ?? ""),
      scopes,
      selectedExpiryDays
    });
    if (!parsed.success) {
      setFeedback({
        error: true,
        text: parsed.error.issues[0]?.message ?? m.errors.invalidInput
      });
      return;
    }
    const expiryDays = Math.max(1, parsed.data.selectedExpiryDays);
    await mutation.run(async () => {
      setFeedback(undefined);
      setIssued(undefined);
      try {
        const result = await issueAccessToken(
          createBrowserApiClient(),
          target,
          {
            name: parsed.data.name,
            scopes: parsed.data.scopes,
            expiryDays
          },
          { csrfToken: readCsrfCredential() }
        );
        setTokens((current) => [result.data.token, ...current]);
        setIssued(result.data);
        setIsIssuing(false);
        setPendingAction(undefined);
        form.reset();
      } catch (error) {
        setFeedback(tokenFailure(error, m));
      }
    });
  }

  async function revoke(token: AccessToken) {
    await mutation.run(async () => {
      setFeedback(undefined);
      setIssued(undefined);
      try {
        const result = await revokeAccessToken(createBrowserApiClient(), target, token.id, {
          csrfToken: readCsrfCredential()
        });
        setTokens((current) => current.map((candidate) => (candidate.id === token.id ? result.data : candidate)));
        setPendingAction(undefined);
        setFeedback({ error: false, text: formatMessage(m.revokedFeedback, { name: token.name }) });
      } catch (error) {
        setPendingAction(undefined);
        setFeedback(tokenFailure(error, m));
      }
    });
  }

  async function rotate(token: AccessToken) {
    await mutation.run(async () => {
      setFeedback(undefined);
      setIssued(undefined);
      try {
        const result = await rotateAccessToken(createBrowserApiClient(), target, token.id, undefined, {
          csrfToken: readCsrfCredential()
        });
        setTokens((current) => [
          result.data.token,
          ...current.map((candidate) =>
            candidate.id === token.id
              ? { ...candidate, status: "revoked" as const, revokedAt: new Date().toISOString() }
              : candidate
          )
        ]);
        setIssued(result.data);
        setPendingAction(undefined);
      } catch (error) {
        setPendingAction(undefined);
        setFeedback(tokenFailure(error, m));
      }
    });
  }

  async function copyIssued() {
    if (issued === undefined) return;
    try {
      await navigator.clipboard.writeText(issued.plaintext);
      setFeedback({ error: false, text: m.copied });
    } catch {
      setFeedback({ error: true, text: m.copyFailed });
    }
  }

  function confirmPendingAction() {
    if (pendingAction === undefined) return;
    if (pendingAction.action === "rotate") {
      void rotate(pendingAction.token);
      return;
    }
    void revoke(pendingAction.token);
  }

  function openIssuing() {
    setFeedback(undefined);
    setIsIssuing(true);
  }

  function cancelIssuing() {
    setFeedback(undefined);
    setIsIssuing(false);
  }

  function dismissIssued() {
    setFeedback(undefined);
    setIssued(undefined);
  }

  function clearFilters() {
    setQuery("");
    setStatusFilter("all");
  }

  return {
    activeTokens,
    cancelIssuing,
    clearFilters,
    confirmPendingAction,
    copyIssued,
    dismissIssued,
    feedback,
    isFiltering: query !== deferredQuery,
    isIssuing,
    isPending: mutation.isPending,
    issue,
    issued,
    openIssuing,
    pendingAction,
    query,
    setPendingAction,
    setQuery,
    setStatusFilter,
    showFilters: tokens.length >= 8,
    statusFilter,
    tokens,
    visibleTokens
  };
}

function tokenFailure(
  error: unknown,
  m: Messages["accountPages"]["tokens"]
): { readonly error: true; readonly text: string } {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN")
    return { error: true, text: m.errors.outcomeUnknown };
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED")
    return { error: true, text: m.errors.reauthenticate };
  if (error instanceof ApiError && error.status === 403) return { error: true, text: m.errors.forbidden };
  if (error instanceof ApiError && error.status === 409) return { error: true, text: m.errors.conflict };
  if (error instanceof ApiError && (error.status === 400 || error.status === 422))
    return { error: true, text: m.errors.invalidInput };
  return { error: true, text: m.errors.server };
}
