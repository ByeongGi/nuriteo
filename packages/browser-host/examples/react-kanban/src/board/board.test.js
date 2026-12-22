import assert from "node:assert/strict";
import { test } from "node:test";

import { matches, NO_FILTERS } from "./filters.ts";
import { withHistory } from "./history.ts";
import { boardReducer, columnOf, moveToward } from "./reducer.ts";
import { dateAfter, seedBoard } from "./seed.ts";
import { parseBoard } from "./storage.ts";

test("카드를 다른 열의 카드 앞에 놓는다", () => {
  const board = boardReducer(seedBoard(), { type: "move", id: "seed-1", to: "doing", before: "seed-5" });
  assert.deepEqual(board.order.todo, ["seed-2", "seed-3"]);
  assert.deepEqual(board.order.doing, ["seed-4", "seed-1", "seed-5"]);
});

test("제자리에 놓으면 보드가 그대로다", () => {
  const board = seedBoard();
  assert.equal(boardReducer(board, { type: "move", id: "seed-1", to: "todo", before: "seed-2" }), board);
  assert.equal(boardReducer(board, { type: "move", id: "seed-1", to: "todo", before: "seed-1" }), board);
});

test("방향키로 옮기고 끝에서는 멈춘다", () => {
  const board = seedBoard();
  const down = moveToward(board, "seed-1", "down");
  assert.ok(down);
  assert.deepEqual(boardReducer(board, down).order.todo, ["seed-2", "seed-1", "seed-3"]);
  assert.equal(moveToward(board, "seed-1", "up"), undefined);
  assert.equal(moveToward(board, "seed-1", "left"), undefined);
  assert.equal(moveToward(board, "seed-7", "right"), undefined);
});

test("지운 카드는 어느 열에도 없다", () => {
  const board = boardReducer(seedBoard(), { type: "remove", id: "seed-4" });
  assert.equal(columnOf(board, "seed-4"), undefined);
  assert.equal(board.cards["seed-4"], undefined);
});

test("되돌리고 다시 실행한다", () => {
  const reduce = withHistory(boardReducer);
  const start = { past: [], present: seedBoard(), future: [] };
  const removed = reduce(start, { type: "remove", id: "seed-1" });
  const undone = reduce(removed, { type: "undo" });
  assert.equal(undone.present, start.present);
  assert.equal(reduce(undone, { type: "redo" }).present, removed.present);
  assert.equal(reduce(start, { type: "undo" }), start);
});

test("모양이 다른 저장 값은 쓰지 않는다", () => {
  const board = seedBoard();
  assert.deepEqual(parseBoard(JSON.parse(JSON.stringify(board))), board);
  assert.equal(parseBoard(null), undefined);
  assert.equal(parseBoard({ ...board, order: { ...board.order, done: [] } }), undefined, "열에 없는 카드");
  assert.equal(parseBoard({ ...board, order: { ...board.order, done: ["seed-1"] } }), undefined, "두 열에 있는 카드");
});

test("검색어와 라벨로 거른다", () => {
  const card = seedBoard().cards["seed-1"];
  assert.ok(card);
  assert.ok(matches(card, { ...NO_FILTERS, query: "카드사", label: "결제" }));
  assert.ok(!matches(card, { ...NO_FILTERS, priority: "low" }));
});

test("날짜 계산은 달을 넘긴다", () => {
  assert.equal(dateAfter(1, new Date(2026, 0, 31)), "2026-02-01");
});
