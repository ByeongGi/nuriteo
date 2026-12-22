import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { seedOrders } from "./seed";
import type { Order } from "./types";

const FILE = path.join(process.cwd(), "data", "orders.json");

// 개발 서버는 코드를 고칠 때마다 이 모듈을 다시 읽습니다. 쓰기 줄은 globalThis에 두어야 끊기지 않습니다.
const shared = globalThis as typeof globalThis & { __orderWrites?: Promise<unknown> };

async function save(orders: readonly Order[]): Promise<void> {
  await mkdir(path.dirname(FILE), { recursive: true });
  // 새 파일에 다 쓴 뒤 이름을 바꿉니다. 쓰는 도중에 읽어도 반쪽짜리 파일을 보지 않습니다.
  const temporary = `${FILE}.tmp`;
  await writeFile(temporary, `${JSON.stringify(orders, null, 2)}\n`);
  await rename(temporary, FILE);
}

async function load(): Promise<Order[] | undefined> {
  try {
    return JSON.parse(await readFile(FILE, "utf8")) as Order[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** 읽고 고쳐 쓰는 작업을 한 번에 하나씩 돌립니다. 동시에 온 요청이 서로의 변경을 덮어쓰지 않습니다. */
export function updateOrders<T>(change: (orders: Order[]) => { readonly orders: readonly Order[]; readonly result: T }): Promise<T> {
  const run = async (): Promise<T> => {
    const { orders, result } = change((await load()) ?? seedOrders(new Date()));
    await save(orders);
    return result;
  };
  const next = (shared.__orderWrites ?? Promise.resolve()).then(run, run);
  shared.__orderWrites = next;
  return next;
}

export async function readOrders(): Promise<Order[]> {
  return (await load()) ?? updateOrders((orders) => ({ orders, result: orders }));
}
