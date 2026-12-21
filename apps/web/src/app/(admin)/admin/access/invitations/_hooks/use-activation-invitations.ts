"use client";

import { useRouter } from "next/navigation";
import { useDeferredValue, useState } from "react";

import { createActivationInvitationSchema } from "@/app/(admin)/admin/access/invitations/_schema/activation-invitation.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { collaborationError, readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { issueActivationInvitation, listActivationInvitations, reissueActivationInvitation, revokeActivationInvitation } from "@/services/activation/api.ts";

import type { ChangeEvent, FormEvent } from "react";
import type { ActivationInvitation, ActivationInvitationCollection } from "@nuriteo/api-client";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

export function useActivationInvitations(initial: ActivationInvitationCollection) {
  const messages = useMessages();
  const inviteCopy = useMessages().admin.invitations.hook;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [oneTimeUrl, setOneTimeUrl] = useState<string>();
  const [deliveryNotice, setDeliveryNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [revokeTarget, setRevokeTarget] = useState<ActivationInvitation>();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | ActivationInvitation["status"]>("all");
  const [pages, setPages] = useState<readonly ActivationInvitationCollection[]>([initial]);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageLoading, setPageLoading] = useState(false);
  const page = pages[pageIndex] ?? initial;
  const invitations = page.items;
  const deferredQuery = useDeferredValue(query).trim().toLocaleLowerCase("ko-KR");
  const visibleInvitations = invitations.filter((invitation) => (
    (statusFilter === "all" || invitation.status === statusFilter)
    && (deferredQuery.length === 0 || invitation.email.toLocaleLowerCase("ko-KR").includes(deferredQuery))
  ));

  async function mutate(
    operation: "activation-invitation-issue" | "activation-invitation-terminal",
    action: () => Promise<void>
  ) {
    await mutation.run(async () => {
      setError(undefined);
      setOneTimeUrl(undefined);
      setDeliveryNotice(undefined);
      try {
        await action();
        try {
          const refreshed = await listActivationInvitations(createBrowserApiClient(), { limit: 25 });
          setPages([refreshed.data]);
          setPageIndex(0);
        } catch {
          setError(inviteCopy.refreshFailed);
        }
        router.refresh();
      } catch (cause) {
        setError(collaborationError(cause, operation, messages));
      }
    });
  }

  async function reissue(invitationId: string) {
    await mutate("activation-invitation-terminal", async () => {
      const result = await reissueActivationInvitation(
        createBrowserApiClient(),
        { invitationId },
        { csrfToken: readCsrfCredential() }
      );
      if (result.data.delivery === "email_queued") {
        setDeliveryNotice(inviteCopy.reissued);
      } else {
        setOneTimeUrl(result.data.activationUrl.consume());
      }
    });
  }

  async function revoke() {
    if (revokeTarget === undefined) return;
    await mutate("activation-invitation-terminal", async () => {
      await revokeActivationInvitation(
        createBrowserApiClient(),
        revokeTarget.id,
        { csrfToken: readCsrfCredential() }
      );
      setDeliveryNotice(formatMessage(inviteCopy.revoked, { email: revokeTarget.email }));
    });
    setRevokeTarget(undefined);
  }

  async function nextPage() {
    if (pageIndex < pages.length - 1) {
      setPageIndex((current) => current + 1);
      return;
    }
    if (page.nextCursor === null || pageLoading) return;
    setPageLoading(true);
    setError(undefined);
    try {
      const result = await listActivationInvitations(createBrowserApiClient(), { cursor: page.nextCursor, limit: 25 });
      setPages((current) => [...current, result.data]);
      setPageIndex((current) => current + 1);
    } catch (cause) {
      setError(collaborationError(cause, "activation-invitation-terminal", messages));
    } finally {
      setPageLoading(false);
    }
  }

  function clearFilters() {
    setQuery("");
    setStatusFilter("all");
  }

  return {
    dismissOneTimeUrl: () => setOneTimeUrl(undefined),
    deliveryNotice,
    error,
    invitations,
    mutation,
    nextPage,
    oneTimeUrl,
    page,
    pageIndex,
    pageLoading,
    pages,
    previousPage: () => setPageIndex((current) => Math.max(0, current - 1)),
    onQueryChange: (event: ChangeEvent<HTMLInputElement>) => setQuery(event.currentTarget.value),
    query,
    reissue,
    clearFilters,
    closeRevoke: () => setRevokeTarget(undefined),
    openRevoke: setRevokeTarget,
    revoke,
    revokeTarget,
    setStatusFilter,
    statusFilter,
    visibleInvitations
  };
}

export function useNewActivationInvitation() {
  const t = useMessages();
  const inviteCopy = t.admin.invitations.hook;
  const mutation = useExclusiveMutation();
  const [oneTimeUrl, setOneTimeUrl] = useState<string>();
  const [deliveryNotice, setDeliveryNotice] = useState<string>();
  const [error, setError] = useState<string>();

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const parsed = createActivationInvitationSchema(t).safeParse({
      email: String(data.get("email") ?? ""),
      expiresInSeconds: Number(data.get("expiresInSeconds"))
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t.admin.invitations.schema.emailRequired);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      setOneTimeUrl(undefined);
      setDeliveryNotice(undefined);
      try {
        const result = await issueActivationInvitation(
          createBrowserApiClient(),
          {
            email: parsed.data.email,
            expiresInSeconds: parsed.data.expiresInSeconds
          },
          { csrfToken: readCsrfCredential() }
        );
        if (result.data.delivery === "email_queued") {
          setDeliveryNotice(inviteCopy.queued);
        } else {
          setOneTimeUrl(result.data.activationUrl.consume());
        }
        form.reset();
      } catch (cause) {
        setError(collaborationError(cause, "activation-invitation-issue", t));
      }
    });
  }

  return { deliveryNotice, error, issue, mutation, oneTimeUrl, startAnother: () => setOneTimeUrl(undefined) };
}
