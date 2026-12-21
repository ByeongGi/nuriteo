"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { changeStatus, createOrder, deleteOrder } from "@/lib/orders";
import { isOrderStatus } from "@/lib/types";
import { parseOrder } from "@/lib/validation";
import type { OrderErrors } from "@/lib/validation";

// 서버 액션은 누구나 부를 수 있는 공개 엔드포인트입니다. 인자를 믿지 말고,
// 실제 서비스에서는 각 액션의 첫 줄에서 로그인과 권한을 확인하세요.

export interface CreateOrderState {
  readonly errors: OrderErrors;
}

export async function createOrderAction(_previous: CreateOrderState, form: FormData): Promise<CreateOrderState> {
  const parsed = parseOrder(form);
  if (!parsed.ok) return { errors: parsed.errors };
  const order = await createOrder(parsed.value);
  revalidatePath("/", "layout");
  redirect(`/orders/${order.id}`);
}

export async function changeStatusAction(id: string, status: string): Promise<{ readonly error?: string }> {
  if (!isOrderStatus(status)) return { error: "알 수 없는 상태입니다." };
  const changed = await changeStatus(String(id), status);
  revalidatePath("/", "layout");
  return changed ? {} : { error: "그사이 주문이 바뀌었습니다. 지금 상태를 확인하고 다시 시도하세요." };
}

export async function deleteOrderAction(id: string): Promise<void> {
  await deleteOrder(String(id));
  revalidatePath("/", "layout");
  redirect("/orders");
}
