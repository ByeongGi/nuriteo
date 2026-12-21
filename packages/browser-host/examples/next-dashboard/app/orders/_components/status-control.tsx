"use client";

import { useOptimistic, useState, useTransition } from "react";

import { StatusBadge } from "@/app/_components/status-badge";
import { NEXT_STATUSES } from "@/lib/types";
import type { OrderStatus } from "@/lib/types";
import { changeStatusAction } from "../actions";

const ACTION_LABELS: Record<OrderStatus, string> = { pending: "대기로 되돌리기", paid: "결제 확인", shipped: "배송 시작", cancelled: "주문 취소" };

export function StatusControl({ id, status }: Readonly<{ id: string; status: OrderStatus }>) {
  // 서버의 답을 기다리는 동안 바뀔 상태를 먼저 보여 줍니다. 실패하면 원래 상태로 돌아갑니다.
  const [shown, showNext] = useOptimistic(status);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string>();

  const change = (next: OrderStatus) => {
    setError(undefined);
    startTransition(async () => {
      showNext(next);
      const result = await changeStatusAction(id, next);
      if (result.error !== undefined) startTransition(() => setError(result.error));
    });
  };

  return (
    <div className="status-control">
      <StatusBadge status={shown} />
      {NEXT_STATUSES[shown].map((next) => (
        <button className={next === "cancelled" ? "secondary" : undefined} disabled={isPending} key={next} type="button" onClick={() => change(next)}>
          {ACTION_LABELS[next]}
        </button>
      ))}
      {error === undefined ? null : <p className="field-error" role="alert">{error}</p>}
    </div>
  );
}
