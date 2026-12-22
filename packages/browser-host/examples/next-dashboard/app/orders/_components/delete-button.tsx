"use client";

import { useState, useTransition } from "react";

import { deleteOrderAction } from "../actions";

/** 되돌릴 수 없는 동작이라 한 번 더 묻습니다. */
export function DeleteButton({ id }: Readonly<{ id: string }>) {
  const [isAsking, setIsAsking] = useState(false);
  const [isPending, startTransition] = useTransition();
  if (!isAsking) return <button className="danger" type="button" onClick={() => setIsAsking(true)}>주문 삭제</button>;
  return (
    <div className="status-control" role="group" aria-label="삭제 확인">
      <span>{id}을(를) 지울까요? 되돌릴 수 없습니다.</span>
      <button className="danger" type="button" disabled={isPending} onClick={() => startTransition(() => deleteOrderAction(id))}>삭제</button>
      <button className="secondary" type="button" disabled={isPending} onClick={() => setIsAsking(false)}>그만두기</button>
    </div>
  );
}
