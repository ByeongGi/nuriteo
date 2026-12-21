import { STATUS_LABELS } from "@/lib/types";
import type { OrderStatus } from "@/lib/types";

export function StatusBadge({ status }: Readonly<{ status: OrderStatus }>) {
  return <span className={`badge badge-${status}`}>{STATUS_LABELS[status]}</span>;
}
