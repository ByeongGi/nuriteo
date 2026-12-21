import { isOrderStatus } from "@/lib/types";
import type { OrderQuery } from "@/lib/orders";

export type RawSearchParams = Record<string, string | string[] | undefined>;

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? "";

/** 주소창의 값은 누구나 고칠 수 있으니, 모르는 값은 기본값으로 봅니다. */
export function parseOrderQuery(params: RawSearchParams): OrderQuery {
  const status = first(params.status);
  const page = Number(first(params.page));
  return {
    text: first(params.q).slice(0, 80),
    status: isOrderStatus(status) ? status : undefined,
    page: Number.isInteger(page) && page > 0 ? page : 1
  };
}

export function orderQueryString({ text, status, page }: OrderQuery): string {
  const params = new URLSearchParams();
  if (text !== "") params.set("q", text);
  if (status !== undefined) params.set("status", status);
  if (page > 1) params.set("page", String(page));
  const encoded = params.toString();
  return encoded === "" ? "" : `?${encoded}`;
}
