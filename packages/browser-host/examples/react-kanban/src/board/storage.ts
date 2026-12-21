import { COLUMNS, PRIORITIES } from "./types.ts";
import type { Board, Card } from "./types.ts";

const KEY = "react-kanban:v1";

/** 저장된 보드. 없거나 모양이 다르면 undefined입니다. */
export function loadBoard(): Board | undefined {
  try {
    return parseBoard(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    // 저장소가 막혀 있거나 JSON이 깨졌습니다.
    return undefined;
  }
}

/** 저장했으면 true. 저장소가 막혔거나 가득 차면 false입니다. */
export function saveBoard(board: Board): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(board));
    return true;
  } catch {
    return false;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function isCard(value: unknown): value is Card {
  return isRecord(value)
    && [value.id, value.title, value.description, value.due].every((field) => typeof field === "string")
    && typeof value.priority === "string" && Object.hasOwn(PRIORITIES, value.priority)
    && isStrings(value.labels);
}

/** 모든 카드가 정확히 한 열에 한 번 있어야 보드입니다. */
export function parseBoard(value: unknown): Board | undefined {
  if (!isRecord(value) || !isRecord(value.cards) || !isRecord(value.order)) return undefined;
  const { cards, order } = value;
  if (!Object.entries(cards).every(([id, card]) => isCard(card) && card.id === id)) return undefined;
  if (!COLUMNS.every((column) => isStrings(order[column.id]))) return undefined;
  const placed = COLUMNS.flatMap((column) => order[column.id] as string[]);
  if (placed.length !== Object.keys(cards).length || new Set(placed).size !== placed.length || !placed.every((id) => Object.hasOwn(cards, id))) return undefined;
  return value as Board;
}
