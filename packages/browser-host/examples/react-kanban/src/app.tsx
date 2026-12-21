import { useCallback, useState } from "react";

import { allLabels, matches, NO_FILTERS } from "./board/filters.ts";
import { moveToward } from "./board/reducer.ts";
import type { Direction } from "./board/reducer.ts";
import { seedBoard } from "./board/seed.ts";
import { COLUMNS } from "./board/types.ts";
import type { CardFields, ColumnId } from "./board/types.ts";
import { CardDialog } from "./components/card-dialog.tsx";
import { Column } from "./components/column.tsx";
import { Toolbar } from "./components/toolbar.tsx";
import { useBoard } from "./hooks/use-board.ts";

type Editing = { kind: "new"; column: ColumnId } | { kind: "card"; id: string };

export function App() {
  const { board, dispatch, isSaved, canUndo, canRedo } = useBoard();
  const [filters, setFilters] = useState(NO_FILTERS);
  const [editing, setEditing] = useState<Editing>();
  const editedCard = editing?.kind === "card" ? board.cards[editing.id] : undefined;

  const save = (fields: CardFields) => {
    if (editing?.kind === "new") dispatch({ type: "add", column: editing.column, card: { id: crypto.randomUUID(), ...fields } });
    if (editing?.kind === "card") dispatch({ type: "edit", id: editing.id, fields });
    setEditing(undefined);
  };

  const step = useCallback((id: string, direction: Direction) => {
    const action = moveToward(board, id, direction);
    if (action !== undefined) dispatch(action);
  }, [board, dispatch]);

  return (
    <div className="app">
      <Toolbar
        filters={filters}
        labels={allLabels(board)}
        canUndo={canUndo}
        canRedo={canRedo}
        onFilters={setFilters}
        onUndo={() => dispatch({ type: "undo" })}
        onRedo={() => dispatch({ type: "redo" })}
        onReset={() => dispatch({ type: "replace", board: seedBoard() })}
      />
      {isSaved ? null : <p className="notice" role="status">이 브라우저에 저장하지 못했습니다. 새로고침하면 바뀐 내용이 사라집니다.</p>}
      <main className="board">
        {COLUMNS.map((column) => (
          <Column
            key={column.id}
            column={column}
            cards={board.order[column.id].flatMap((id) => board.cards[id] ?? []).filter((card) => matches(card, filters))}
            total={board.order[column.id].length}
            onAdd={() => setEditing({ kind: "new", column: column.id })}
            onOpen={(id) => setEditing({ kind: "card", id })}
            onDropCard={(id, before) => dispatch({ type: "move", id, to: column.id, before })}
            onStep={step}
          />
        ))}
      </main>
      {editing !== undefined && (editing.kind === "new" || editedCard !== undefined) ? (
        <CardDialog
          key={editing.kind === "new" ? "new" : editing.id}
          card={editedCard}
          onSave={save}
          onClose={() => setEditing(undefined)}
          onRemove={() => {
            if (editing.kind === "card") dispatch({ type: "remove", id: editing.id });
            setEditing(undefined);
          }}
        />
      ) : null}
    </div>
  );
}
