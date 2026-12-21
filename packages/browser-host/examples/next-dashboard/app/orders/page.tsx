import type { Metadata } from "next";
import Link from "next/link";

import { StatusBadge } from "@/app/_components/status-badge";
import { formatDate, formatWon } from "@/lib/format";
import { findOrderPage } from "@/lib/orders";
import { orderTotal } from "@/lib/types";
import { OrderFilters } from "./_components/order-filters";
import { orderQueryString, parseOrderQuery } from "./query";
import type { RawSearchParams } from "./query";

export const metadata: Metadata = { title: "주문" };

export default async function OrdersPage({ searchParams }: Readonly<{ searchParams: Promise<RawSearchParams> }>) {
  const query = parseOrderQuery(await searchParams);
  const { orders, page, pageCount, total } = await findOrderPage(query);
  return (
    <>
      <div className="heading">
        <h1>주문</h1>
        {/* 파일 내려받기라 Link가 아니라 일반 링크를 씁니다. */}
        <a className="button secondary" href={`/api/orders/export${orderQueryString({ ...query, page: 1 })}`} download>CSV 내려받기</a>
        <Link className="button" href="/orders/new">새 주문</Link>
      </div>
      <OrderFilters text={query.text} status={query.status} />
      <p className="muted" aria-live="polite">{total}건</p>
      {orders.length === 0 ? (
        <p className="panel">조건에 맞는 주문이 없습니다. 검색어나 상태를 바꿔 보세요.</p>
      ) : (
        <div className="panel table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">주문 번호</th>
                <th scope="col">고객</th>
                <th scope="col">주문일</th>
                <th scope="col">상태</th>
                <th className="number" scope="col">금액</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.id}>
                  <td><Link href={`/orders/${order.id}`}>{order.id}</Link></td>
                  <td>{order.customer}<br /><span className="muted">{order.email}</span></td>
                  <td>{formatDate(order.createdAt)}</td>
                  <td><StatusBadge status={order.status} /></td>
                  <td className="number">{formatWon(orderTotal(order))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pagination" aria-label="페이지">
        {page > 1 ? <Link href={`/orders${orderQueryString({ ...query, page: page - 1 })}`}>이전</Link> : null}
        <span>{page} / {pageCount}</span>
        {page < pageCount ? <Link href={`/orders${orderQueryString({ ...query, page: page + 1 })}`}>다음</Link> : null}
      </nav>
    </>
  );
}
