import type { OrderItem } from "./types";

export type OrderField = "customer" | "email" | "items";
export type OrderErrors = Partial<Record<OrderField, string>>;

export type ParsedOrder =
  | { readonly ok: true; readonly value: { readonly customer: string; readonly email: string; readonly items: readonly OrderItem[] } }
  | { readonly ok: false; readonly errors: OrderErrors };

const MAX_ITEMS = 10;
const text = (form: FormData, name: string): string => String(form.get(name) ?? "").trim();
const wholeNumber = (value: string, min: number, max: number): number | undefined => {
  const parsed = Number(value);
  return value !== "" && Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined;
};

/** 브라우저의 검사는 건너뛸 수 있으므로 서버에서 다시 확인합니다. */
export function parseOrder(form: FormData): ParsedOrder {
  const errors: OrderErrors = {};
  const customer = text(form, "customer");
  const email = text(form, "email").toLowerCase();
  if (customer.length < 2 || customer.length > 40) errors.customer = "고객 이름을 2~40자로 입력하세요.";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) errors.email = "이메일 주소를 확인하세요. 예: name@example.com";

  const names = form.getAll("itemName").map((value) => String(value).trim());
  const quantities = form.getAll("itemQuantity").map(String);
  const prices = form.getAll("itemPrice").map(String);
  const items: OrderItem[] = [];
  names.forEach((name, index) => {
    const quantity = wholeNumber(quantities[index] ?? "", 1, 999);
    const unitPrice = wholeNumber(prices[index] ?? "", 0, 100_000_000);
    if (name === "" || name.length > 80 || quantity === undefined || unitPrice === undefined) errors.items = "모든 상품의 이름, 수량(1~999), 단가를 입력하세요.";
    else items.push({ name, quantity, unitPrice });
  });
  if (names.length === 0 || names.length > MAX_ITEMS) errors.items = `상품을 1~${MAX_ITEMS}개 넣으세요.`;

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value: { customer, email, items } };
}
