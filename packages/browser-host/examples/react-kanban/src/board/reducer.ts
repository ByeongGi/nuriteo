import { COLUMNS } from "./types.ts";
import type { Board, Card, CardFields, ColumnId } from "./types.ts";

export type BoardAction =
  | { type: "add"; card: Card; column: ColumnId }
  | { type: "edit"; id: string; fields: CardFields }
  | { type: "remove"; id: string }
  /** `before` 카드 앞에 놓습니다. 없으면 열의 끝입니다. */
  | { type: "move"; id: string; to: ColumnId; before?: string }
  | { type: "replace"; board: Board };

export function boardReducer(board: Board, action: BoardAction): Board {
  switch (action.type) {
    case "add":
      return {
        cards: { ...board.cards, [action.card.id]: action.card },
        order: { ...board.order, [action.column]: [...board.order[action.column], action.card.id] }
      };
    case "edit": {
      const card = board.cards[action.id];
      if (card === undefined) return board;
      return { ...board, cards: { ...board.cards, [action.id]: { ...card, ...action.fields } } };
    }
    case "remove": {
      const from = columnOf(board, action.id);
      if (from === undefined) return board;
      const { [action.id]: _removed, ...cards } = board.cards;
      return { cards, order: { ...board.order, [from]: board.order[from].filter((id) => id !== action.id) } };
    }
    case "move":
      return moveCard(board, action.id, action.to, action.before);
    case "replace":
      return action.board;
  }
}

function moveCard(board: Board, id: string, to: ColumnId, before: string | undefined): Board {
  const from = columnOf(board, id);
  if (from === undefined || before === id) return board;
  const target = board.order[to].filter((other) => other !== id);
  const found = before === undefined ? -1 : target.indexOf(before);
  target.splice(found === -1 ? target.length : found, 0, id);
  // 제자리에 놓으면 같은 보드를 돌려줘 실행 취소 기록이 늘지 않게 합니다.
  if (from === to && target.every((other, index) => other === board.order[to][index])) return board;
  const order = { ...board.order, [to]: target };
  if (from !== to) order[from] = board.order[from].filter((other) => other !== id);
  return { ...board, order };
}

export function columnOf(board: Board, id: string): ColumnId | undefined {
  return COLUMNS.find((column) => board.order[column.id].includes(id))?.id;
}

export type Direction = "up" | "down" | "left" | "right";

/** 방향키 이동을 `move` 동작으로 바꿉니다. 더 갈 곳이 없으면 undefined입니다. */
export function moveToward(board: Board, id: string, direction: Direction): BoardAction | undefined {
  const from = columnOf(board, id);
  if (from === undefined) return undefined;
  const ids = board.order[from];
  const at = ids.indexOf(id);
  if (direction === "up") return at === 0 ? undefined : { type: "move", id, to: from, before: ids[at - 1] };
  if (direction === "down") return at === ids.length - 1 ? undefined : { type: "move", id, to: from, before: ids[at + 2] };
  const column = COLUMNS[COLUMNS.findIndex((item) => item.id === from) + (direction === "left" ? -1 : 1)];
  return column === undefined ? undefined : { type: "move", id, to: column.id, before: board.order[column.id][at] };
}
