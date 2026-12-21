import { connection } from "next/server";
import { cache } from "react";

import { readOrders, updateOrders } from "./store";
import { NEXT_STATUSES, ORDER_STATUSES, orderTotal } from "./types";
import type { Order, OrderItem, OrderStatus } from "./types";

export const PAGE_SIZE = 8;

/** 한 요청 안에서는 여러 컴포넌트가 불러도 파일을 한 번만 읽습니다. */
const allOrders = cache(async (): Promise<Order[]> => {
  // 빌드할 때가 아니라 요청이 올 때마다 읽습니다.
  await connection();
  return readOrders();
});

export interface OrderQuery {
  readonly text: string;
  readonly status: OrderStatus | undefined;
  readonly page: number;
}

export interface OrderPage {
  readonly orders: readonly Order[];
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
}

function matches(order: Order, { text, status }: Omit<OrderQuery, "page">): boolean {
  if (status !== undefined && order.status !== status) return false;
  const needle = text.trim().toLowerCase();
  return needle === "" || [order.id, order.customer, order.email, ...order.items.map((item) => item.name)].some((field) => field.toLowerCase().includes(needle));
}

export async function findOrders(query: Omit<OrderQuery, "page">): Promise<Order[]> {
  return (await allOrders()).filter((order) => matches(order, query));
}

export async function findOrderPage(query: OrderQuery): Promise<OrderPage> {
  const found = await findOrders(query);
  const pageCount = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
  // 필터를 바꿔 쪽수가 줄었으면 마지막 쪽을 보여 줍니다.
  const page = Math.min(Math.max(1, query.page), pageCount);
  return { orders: found.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), page, pageCount, total: found.length };
}

export async function getOrder(id: string): Promise<Order | undefined> {
  return (await allOrders()).find((order) => order.id === id);
}

export interface Summary {
  readonly revenue: number;
  readonly averageOrder: number;
  readonly customers: number;
  readonly byStatus: Record<OrderStatus, number>;
}

export async function getSummary(): Promise<Summary> {
  const orders = await allOrders();
  const sold = orders.filter((order) => order.status === "paid" || order.status === "shipped");
  const revenue = sold.reduce((sum, order) => sum + orderTotal(order), 0);
  return {
    revenue,
    averageOrder: sold.length === 0 ? 0 : Math.round(revenue / sold.length),
    customers: new Set(orders.map((order) => order.email)).size,
    byStatus: Object.fromEntries(ORDER_STATUSES.map((status) => [status, orders.filter((order) => order.status === status).length])) as Record<OrderStatus, number>
  };
}

export interface MonthlyRevenue {
  /** `2026-01` */
  readonly month: string;
  readonly revenue: number;
}

export async function getMonthlyRevenue(months = 6): Promise<MonthlyRevenue[]> {
  // 느린 집계 쿼리를 흉내 냅니다. 페이지의 나머지는 기다리지 않고 먼저 나옵니다.
  await new Promise((resolve) => setTimeout(resolve, 800));
  const orders = await allOrders();
  const now = new Date();
  return Array.from({ length: months }, (_, index) => {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1 - index), 1));
    const month = start.toISOString().slice(0, 7);
    const sold = orders.filter((order) => order.createdAt.startsWith(month) && (order.status === "paid" || order.status === "shipped"));
    return { month, revenue: sold.reduce((sum, order) => sum + orderTotal(order), 0) };
  });
}

export function createOrder(input: { readonly customer: string; readonly email: string; readonly items: readonly OrderItem[] }): Promise<Order> {
  return updateOrders((orders) => {
    const lastNumber = orders.reduce((max, order) => Math.max(max, Number(order.id.slice("ORD-".length))), 1000);
    const order: Order = { ...input, id: `ORD-${lastNumber + 1}`, status: "pending", createdAt: new Date().toISOString() };
    return { orders: [order, ...orders], result: order };
  });
}

/** 바꿨으면 true. 주문이 없거나 허용하지 않는 상태 변경이면 false입니다. */
export function changeStatus(id: string, status: OrderStatus): Promise<boolean> {
  return updateOrders((orders) => {
    const order = orders.find((entry) => entry.id === id);
    // 화면의 버튼이 아니라 저장된 상태로 판단합니다. 다른 사람이 먼저 바꿨을 수 있습니다.
    if (order === undefined || !NEXT_STATUSES[order.status].includes(status)) return { orders, result: false };
    return { orders: orders.map((entry) => (entry.id === id ? { ...entry, status } : entry)), result: true };
  });
}

export function deleteOrder(id: string): Promise<boolean> {
  return updateOrders((orders) => {
    const remaining = orders.filter((order) => order.id !== id);
    return { orders: remaining, result: remaining.length < orders.length };
  });
}
