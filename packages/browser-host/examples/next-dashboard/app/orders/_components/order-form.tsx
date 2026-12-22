"use client";

import { useActionState, useRef, useState } from "react";

import { formatWon } from "@/lib/format";
import { createOrderAction } from "../actions";

interface DraftItem {
  readonly key: number;
  readonly name: string;
  readonly quantity: string;
  readonly price: string;
}

const emptyItem = (key: number): DraftItem => ({ key, name: "", quantity: "1", price: "" });

export function OrderForm() {
  const [{ errors }, submit, isPending] = useActionState(createOrderAction, { errors: {} });
  const [customer, setCustomer] = useState("");
  const [email, setEmail] = useState("");
  const [items, setItems] = useState<readonly DraftItem[]>([emptyItem(0)]);
  const nextKey = useRef(1);

  const change = (key: number, patch: Partial<DraftItem>) => setItems((current) => current.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  const total = items.reduce((sum, item) => sum + (Number(item.quantity) * Number(item.price) || 0), 0);

  return (
    <form action={submit} className="panel form" noValidate>
      <label>
        고객 이름
        <input name="customer" value={customer} onChange={(event) => setCustomer(event.currentTarget.value)} aria-invalid={errors.customer !== undefined} aria-describedby="customer-error" />
      </label>
      <FieldError id="customer-error" message={errors.customer} />
      <label>
        이메일
        <input name="email" type="email" value={email} onChange={(event) => setEmail(event.currentTarget.value)} aria-invalid={errors.email !== undefined} aria-describedby="email-error" />
      </label>
      <FieldError id="email-error" message={errors.email} />

      <fieldset aria-describedby="items-error">
        <legend>상품</legend>
        {items.map((item, index) => (
          <div className="item-row" key={item.key}>
            <input name="itemName" aria-label={`상품 ${index + 1} 이름`} placeholder="상품 이름" value={item.name} onChange={(event) => change(item.key, { name: event.currentTarget.value })} />
            <input name="itemQuantity" aria-label={`상품 ${index + 1} 수량`} type="number" min={1} value={item.quantity} onChange={(event) => change(item.key, { quantity: event.currentTarget.value })} />
            <input name="itemPrice" aria-label={`상품 ${index + 1} 단가`} type="number" min={0} step={100} placeholder="단가" value={item.price} onChange={(event) => change(item.key, { price: event.currentTarget.value })} />
            <button className="secondary" type="button" disabled={items.length === 1} aria-label={`상품 ${index + 1} 빼기`} onClick={() => setItems((current) => current.filter((entry) => entry.key !== item.key))}>빼기</button>
          </div>
        ))}
        <button className="secondary" type="button" onClick={() => setItems((current) => [...current, emptyItem(nextKey.current++)])}>상품 추가</button>
      </fieldset>
      <FieldError id="items-error" message={errors.items} />

      <div className="heading">
        <strong>합계 {formatWon(total)}</strong>
        <button type="submit" disabled={isPending}>{isPending ? "저장 중…" : "주문 만들기"}</button>
      </div>
    </form>
  );
}

function FieldError({ id, message }: Readonly<{ id: string; message: string | undefined }>) {
  return <p className="field-error" id={id} aria-live="polite">{message}</p>;
}
