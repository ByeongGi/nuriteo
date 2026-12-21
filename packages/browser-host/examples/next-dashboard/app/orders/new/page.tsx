import type { Metadata } from "next";

import { OrderForm } from "../_components/order-form";

export const metadata: Metadata = { title: "새 주문" };

export default function NewOrderPage() {
  return (
    <>
      <h1>새 주문</h1>
      <OrderForm />
    </>
  );
}
