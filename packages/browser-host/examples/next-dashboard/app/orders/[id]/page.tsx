import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { formatDate, formatWon } from "@/lib/format";
import { getOrder } from "@/lib/orders";
import { orderTotal } from "@/lib/types";
import { DeleteButton } from "../_components/delete-button";
import { StatusControl } from "../_components/status-control";

type Props = Readonly<{ params: Promise<{ id: string }> }>;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: (await params).id };
}

export default async function OrderPage({ params }: Props) {
  const order = await getOrder((await params).id);
  if (order === undefined) notFound();
  return (
    <>
      <p><Link href="/orders">← 주문 목록</Link></p>
      <h1>{order.id}</h1>
      <section className="panel">
        <p><strong>{order.customer}</strong> <span className="muted">{order.email} · {formatDate(order.createdAt)}</span></p>
        <StatusControl id={order.id} status={order.status} />
        <table>
          <thead>
            <tr><th scope="col">상품</th><th className="number" scope="col">수량</th><th className="number" scope="col">단가</th><th className="number" scope="col">금액</th></tr>
          </thead>
          <tbody>
            {order.items.map((item, index) => (
              <tr key={index}>
                <td>{item.name}</td>
                <td className="number">{item.quantity}</td>
                <td className="number">{formatWon(item.unitPrice)}</td>
                <td className="number">{formatWon(item.quantity * item.unitPrice)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot><tr><th colSpan={3} scope="row">합계</th><td className="number">{formatWon(orderTotal(order))}</td></tr></tfoot>
        </table>
      </section>
      <DeleteButton id={order.id} />
    </>
  );
}
