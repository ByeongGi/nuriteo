import { useEffect, useReducer, useState } from "react";

import { withHistory } from "../board/history.ts";
import { boardReducer } from "../board/reducer.ts";
import { seedBoard } from "../board/seed.ts";
import { loadBoard, saveBoard } from "../board/storage.ts";

const reducer = withHistory(boardReducer);

export function useBoard() {
  const [history, dispatch] = useReducer(reducer, undefined, () => ({ past: [], present: loadBoard() ?? seedBoard(), future: [] }));
  const [isSaved, setIsSaved] = useState(true);
  const board = history.present;

  useEffect(() => setIsSaved(saveBoard(board)), [board]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z") return;
      // 글을 고치는 중이거나 편집 창이 열려 있으면 브라우저의 되돌리기를 씁니다.
      if (event.target instanceof Element && event.target.closest("input, textarea, select, dialog")) return;
      event.preventDefault();
      dispatch({ type: event.shiftKey ? "redo" : "undo" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return { board, dispatch, isSaved, canUndo: history.past.length > 0, canRedo: history.future.length > 0 };
}
