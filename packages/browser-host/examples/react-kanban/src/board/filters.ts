import type { Board, Card, Priority } from "./types.ts";

export type Filters = { query: string; priority: Priority | "all"; label: string };

export const NO_FILTERS: Filters = { query: "", priority: "all", label: "" };

export function matches(card: Card, filters: Filters): boolean {
  const query = filters.query.trim().toLowerCase();
  return (
    (query === "" || `${card.title} ${card.description}`.toLowerCase().includes(query)) &&
    (filters.priority === "all" || card.priority === filters.priority) &&
    (filters.label === "" || card.labels.includes(filters.label))
  );
}

export function allLabels(board: Board): string[] {
  return [...new Set(Object.values(board.cards).flatMap((card) => card.labels))].sort((a, b) => a.localeCompare(b, "ko"));
}
