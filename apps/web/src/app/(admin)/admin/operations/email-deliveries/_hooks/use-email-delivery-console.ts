"use client";

import { useState } from "react";

import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { cancelEmailDelivery, listEmailDeliveries, retryEmailDelivery } from "@/services/email/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { EmailDelivery, EmailDeliveryCollection, EmailDeliveryState } from "@nuriteo/api-client";

export interface EmailDeliveryAction {
  readonly delivery: EmailDelivery;
  readonly operation: "cancel" | "retry";
}

export function useEmailDeliveryConsole(initial: EmailDeliveryCollection) {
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
        setFeedback(deliveryFailure(error));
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
        setFeedback(deliveryFailure(error));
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
        setPages((current) => current.map((page) => ({ ...page, items: page.items.filter((item) => item.id !== delivery.id) })));
        setConfirmation(undefined);
        setFeedback({
          error: false,
          text: operation === "retry"
            ? `${delivery.recipientEmail} 주소로 다시 보내도록 요청했습니다. 진행 상황은 '보낼 예정'에서 확인하세요.`
            : `${delivery.recipientEmail} 주소로 보낼 이메일을 취소했습니다.`
        });
      } catch (error) {
        setConfirmation(undefined);
        setFeedback(deliveryFailure(error));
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

function deliveryFailure(error: unknown): { readonly error: true; readonly text: string } {
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") return { error: true, text: "보안을 위해 다시 로그인한 뒤 다시 시도하세요." };
  if (error instanceof ApiError && error.status === 403) return { error: true, text: "이 이메일을 관리할 권한이 없습니다." };
  if (error instanceof ApiError && (error.status === 412 || error.status === 428 || error.code === "COMMIT_OUTCOME_UNKNOWN")) return { error: true, text: "전송 상태가 변경되었을 수 있습니다. 페이지를 새로 고쳐 확인하세요." };
  if (error instanceof ApiError && error.status === 409) return { error: true, text: "이미 처리된 이메일입니다. 페이지를 새로 고쳐 확인하세요." };
  return { error: true, text: "요청을 완료하지 못했습니다. 잠시 뒤 다시 시도하세요." };
}
