import Link from "next/link";
import { Suspense } from "react";

import { formatDate, formatWon } from "@/lib/format";
import { findOrderPage, getSummary } from "@/lib/orders";
import { orderTotal } from "@/lib/types";
import { RevenueChart } from "./_components/revenue-chart";
import { StatusBadge } from "./_components/status-badge";

export default function DashboardPage() {
  return (
    <>
      <h1>대시보드</h1>
      {/* 구역마다 Suspense로 감싸면 빨리 준비된 구역부터 화면에 나옵니다. */}
      <Suspense fallback={<div className="cards skeleton" style={{ height: 96 }} />}>
        <SummaryCards />
      </Suspense>
      <div className="columns">
        <section className="panel">
          <h2>월별 매출</h2>
          <Suspense fallback={<div className="skeleton" style={{ height: 220 }} />}>
            <RevenueChart />
          </Suspense>
        </section>
        <section className="panel">
          <h2>처리할 주문</h2>
          <Suspense fallback={<div className="skeleton" style={{ height: 220 }} />}>
            <OrdersToShip />
          </Suspense>
        </section>
      </div>
    </>
  );
}

async function SummaryCards() {
  const { revenue, averageOrder, customers, byStatus } = await getSummary();
  const cards = [
    ["총매출", formatWon(revenue)],
    ["평균 주문 금액", formatWon(averageOrder)],
    ["고객", `${customers}명`],
    ["결제 대기", `${byStatus.pending}건`]
  ] as const;
  return (
    <dl className="cards">
      {cards.map(([label, value]) => (
        <div className="panel" key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

async function OrdersToShip() {
  const { orders, total } = await findOrderPage({ text: "", status: "paid", page: 1 });
  if (total === 0) return <p className="muted">배송을 기다리는 주문이 없습니다.</p>;
  return (
    <>
      <ul className="order-list">
        {orders.slice(0, 5).map((order) => (
          <li key={order.id}>
            <Link href={`/orders/${order.id}`}>{order.customer}</Link>
            <span className="muted">{formatDate(order.createdAt)}</span>
            <StatusBadge status={order.status} />
            <span className="number">{formatWon(orderTotal(order))}</span>
          </li>
        ))}
      </ul>
      <Link href="/orders?status=paid">{total}건 모두 보기</Link>
    </>
  );
}
