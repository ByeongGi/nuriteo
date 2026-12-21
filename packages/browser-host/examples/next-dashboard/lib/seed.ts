import type { Order, OrderItem, OrderStatus } from "./types";

const CUSTOMERS = ["김하늘", "이도윤", "박서연", "최지호", "정유나", "강민준", "조은서", "윤시우", "장다은", "임건우"];
const PRODUCTS: readonly (readonly [name: string, unitPrice: number])[] = [
  ["무선 키보드", 89000],
  ["27인치 모니터", 329000],
  ["노트북 거치대", 42000],
  ["USB-C 허브", 56000],
  ["웹캠", 74000],
  ["책상 조명", 38000]
];
const DAY = 24 * 60 * 60 * 1000;

/** 씨앗값이 같으면 늘 같은 수열을 주는 난수(mulberry32). 예시 데이터가 실행할 때마다 바뀌지 않습니다. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 최근 6개월에 걸친 예시 주문. 최신 주문이 먼저 옵니다. */
export function seedOrders(now: Date, count = 64): Order[] {
  const random = seededRandom(20260101);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
  const orders = Array.from({ length: count }, (_, index): Order => {
    const age = Math.floor(random() * 175);
    const customer = pick(CUSTOMERS);
    const items = Array.from({ length: 1 + Math.floor(random() * 3) }, (): OrderItem => {
      const [name, unitPrice] = pick(PRODUCTS);
      return { name, unitPrice, quantity: 1 + Math.floor(random() * 3) };
    });
    // 오래된 주문은 이미 처리됐고, 최근 주문에만 대기 중인 것이 섞여 있습니다.
    const status: OrderStatus = random() < 0.1 ? "cancelled" : age > 14 ? "shipped" : pick(["pending", "paid", "shipped"]);
    return {
      id: `ORD-${String(1001 + index)}`,
      customer,
      email: `customer${CUSTOMERS.indexOf(customer) + 1}@example.com`,
      items,
      status,
      createdAt: new Date(now.getTime() - age * DAY - Math.floor(random() * DAY)).toISOString()
    };
  });
  return orders.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}
