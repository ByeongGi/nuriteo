"use client";

import { useState } from "react";

import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { cancelEmailDelivery, listEmailDeliveries, retryEmailDelivery } from "@/services/email/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { EmailDelivery, EmailDeliveryCollection, EmailDeliveryState } from "@nuriteo/api-client";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

export interface EmailDeliveryAction {
  readonly delivery: EmailDelivery;
  readonly operation: "cancel" | "retry";
}

export function useEmailDeliveryConsole(initial: EmailDeliveryCollection) {
  const emailCopy = useMessages().admin.emailDeliveries.hook;
  const mutation = useExclusiveMutation();
  const [state, setState] = useState<EmailDeliveryState>("dead_letter");
  const [pages, setPages] = useState<readonly EmailDeliveryCollection[]>([initial]);
  const [pageIndex, setPageIndex] = useState(0);
  const [confirmation, setConfirmation] = useState<EmailDeliveryAction>();
  const [feedback, setFeedback] = useState<{ readonly error: boolean; readonly text: string }>();
  const collection = pages[pageIndex] ?? initial;

  async function selectState(next: EmailDeliveryState) {
    setState(next);
    setConfirmation(undefined);
    await mutation.run(async () => {
      try {
        const result = await listEmailDeliveries(createBrowserApiClient(), { state: next, limit: 25 });
        setPages([result.data]);
        setPageIndex(0);
        setFeedback(undefined);
      } catch (error) {
        setFeedback(deliveryFailure(error, emailCopy));
      }
    });
  }

  async function nextPage() {
    if (pageIndex < pages.length - 1) {
      setPageIndex((current) => current + 1);
      return;
    }
    const cursor = collection.nextCursor;
    if (cursor === null) return;
    await mutation.run(async () => {
      try {
        const result = await listEmailDeliveries(createBrowserApiClient(), { state, cursor, limit: 25 });
        setPages((current) => [...current, result.data]);
        setPageIndex((current) => current + 1);
      } catch (error) {
        setFeedback(deliveryFailure(error, emailCopy));
      }
    });
  }

  function previousPage() {
    setPageIndex((current) => Math.max(0, current - 1));
  }

  async function confirm() {
    if (confirmation === undefined) return;
    const { delivery, operation } = confirmation;
    await mutation.run(async () => {
      try {
        const options = {
          csrfToken: readCsrfCredential(),
          idempotencyKey: `notification-${operation}-${crypto.randomUUID()}`
        };
        await (operation === "retry"
          ? retryEmailDelivery(createBrowserApiClient(), delivery, options)
          : cancelEmailDelivery(createBrowserApiClient(), delivery, options));
        setPages((current) =>
          current.map((page) => ({ ...page, items: page.items.filter((item) => item.id !== delivery.id) }))
        );
        setConfirmation(undefined);
        setFeedback({
          error: false,
          text:
            operation === "retry"
              ? formatMessage(emailCopy.retried, { email: delivery.recipientEmail })
              : formatMessage(emailCopy.canceled, { email: delivery.recipientEmail })
        });
      } catch (error) {
        setConfirmation(undefined);
        setFeedback(deliveryFailure(error, emailCopy));
      }
    });
  }

  return {
    cancelConfirmation: () => setConfirmation(undefined),
    collection,
    confirm,
    confirmation,
    feedback,
    mutation,
    nextPage,
    pageIndex,
    pages,
    previousPage,
    requestConfirmation: setConfirmation,
    selectState,
    state
  };
}

function deliveryFailure(
  error: unknown,
  emailCopy: Messages["admin"]["emailDeliveries"]["hook"]
): { readonly error: true; readonly text: string } {
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED")
    return { error: true, text: emailCopy.reauth };
  if (error instanceof ApiError && error.status === 403) return { error: true, text: emailCopy.forbidden };
  if (
    error instanceof ApiError &&
    (error.status === 412 || error.status === 428 || error.code === "COMMIT_OUTCOME_UNKNOWN")
  )
    return { error: true, text: emailCopy.changed };
  if (error instanceof ApiError && error.status === 409) return { error: true, text: emailCopy.handled };
  return { error: true, text: emailCopy.failed };
}
