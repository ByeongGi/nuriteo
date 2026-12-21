import type { NextRequest } from "next/server";

import { parseOrderQuery } from "@/app/orders/query";
import { findOrders } from "@/lib/orders";
import { orderTotal, STATUS_LABELS } from "@/lib/types";

/** 쉼표와 따옴표를 감싸고, 스프레드시트가 수식으로 실행할 첫 글자(= + - @)를 막습니다. */
function cell(value: string | number): string {
  if (typeof value === "number") return String(value);
  const safe = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** GET /api/orders/export?q=&status= : 화면의 검색 조건 그대로 CSV를 내려줍니다. */
export async function GET(request: NextRequest): Promise<Response> {
  const orders = await findOrders(parseOrderQuery(Object.fromEntries(request.nextUrl.searchParams)));
  const rows = [
    ["주문 번호", "고객", "이메일", "상태", "금액", "주문일"],
    ...orders.map((order) => [order.id, order.customer, order.email, STATUS_LABELS[order.status], orderTotal(order), order.createdAt])
  ];
  // 맨 앞의 BOM은 엑셀이 한글을 UTF-8로 읽게 합니다.
  const csv = `\uFEFF${rows.map((row) => row.map(cell).join(",")).join("\r\n")}\r\n`;
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="orders.csv"' }
  });
}
