export type History<State> = { past: State[]; present: State; future: State[] };
export type HistoryAction<Action> = Action | { type: "undo" } | { type: "redo" };

const LIMIT = 100;

/** 리듀서에 실행 취소와 다시 실행을 더합니다. 상태가 그대로면 기록하지 않습니다. */
export function withHistory<State, Action extends { type: string }>(reducer: (state: State, action: Action) => State) {
  return (history: History<State>, action: HistoryAction<Action>): History<State> => {
    const { past, present, future } = history;
    if (action.type === "undo") {
      const previous = past.at(-1);
      return previous === undefined ? history : { past: past.slice(0, -1), present: previous, future: [present, ...future] };
    }
    if (action.type === "redo") {
      const [next, ...rest] = future;
      return next === undefined ? history : { past: [...past, present], present: next, future: rest };
    }
    const next = reducer(present, action as Action);
    return next === present ? history : { past: [...past, present].slice(-LIMIT), present: next, future: [] };
  };
}
