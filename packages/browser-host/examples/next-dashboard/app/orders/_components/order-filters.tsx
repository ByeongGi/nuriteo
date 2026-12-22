"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

import { ORDER_STATUSES, STATUS_LABELS } from "@/lib/types";
import type { OrderStatus } from "@/lib/types";
import { orderQueryString } from "../query";

const TYPING_PAUSE_MS = 300;

/** 검색 조건을 URL에 둡니다. 새로고침하거나 주소를 공유해도 같은 목록이 나옵니다. */
export function OrderFilters({ text, status }: Readonly<{ text: string; status: OrderStatus | undefined }>) {
  const router = useRouter();
  const pathname = usePathname();
  const [draft, setDraft] = useState(text);
  const [isPending, startTransition] = useTransition();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const apply = (next: { readonly text: string; readonly status: OrderStatus | undefined }) => {
    clearTimeout(timer.current);
    // 조건이 바뀌면 첫 쪽부터 봅니다.
    startTransition(() => router.replace(`${pathname}${orderQueryString({ ...next, page: 1 })}`, { scroll: false }));
  };

  return (
    <search className="filters" aria-busy={isPending}>
      <label>
        검색
        <input
          type="search"
          value={draft}
          placeholder="주문 번호, 고객, 상품"
          onChange={(event) => {
            const value = event.currentTarget.value;
            setDraft(value);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => apply({ text: value, status }), TYPING_PAUSE_MS);
          }}
        />
      </label>
      <label>
        상태
        <select
          value={status ?? ""}
          onChange={(event) => apply({ text: draft, status: ORDER_STATUSES.find((entry) => entry === event.currentTarget.value) })}
        >
          <option value="">전체</option>
          {ORDER_STATUSES.map((entry) => <option key={entry} value={entry}>{STATUS_LABELS[entry]}</option>)}
        </select>
      </label>
    </search>
  );
}
