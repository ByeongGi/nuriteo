import { useState } from "react";
import type { DragEvent } from "react";

import type { Direction } from "../board/reducer.ts";
import type { Card, COLUMNS } from "../board/types.ts";
import { CardItem } from "./card-item.tsx";

type Props = {
  column: (typeof COLUMNS)[number];
  /** 필터를 거친 카드 */
  cards: Card[];
  /** 필터와 상관없는 전체 수 */
  total: number;
  onAdd: () => void;
  onOpen: (id: string) => void;
  onDropCard: (id: string, before?: string) => void;
  onStep: (id: string, direction: Direction) => void;
};

/** 마우스 바로 아래에 올 카드의 id. 마지막 카드보다 아래면 undefined입니다. */
function cardBelow(event: DragEvent<HTMLElement>): string | undefined {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-card-id]")];
  return items.find((item) => {
    const box = item.getBoundingClientRect();
    return event.clientY < box.top + box.height / 2;
  })?.dataset.cardId;
}

export function Column({ column, cards, total, onAdd, onOpen, onDropCard, onStep }: Props) {
  /** 놓을 자리: 카드 id면 그 앞, "end"면 끝 */
  const [dropAt, setDropAt] = useState<string>();
  const isOverLimit = column.limit !== undefined && total > column.limit;

  return (
    <section
      className="column"
      aria-label={column.title}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("text/plain")) return;
        event.preventDefault();
        setDropAt(cardBelow(event) ?? "end");
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropAt(undefined);
      }}
      onDrop={(event) => {
        event.preventDefault();
        onDropCard(event.dataTransfer.getData("text/plain"), cardBelow(event));
        setDropAt(undefined);
      }}
    >
      <header>
        <h2>{column.title}</h2>
        <span className={isOverLimit ? "count over" : "count"} title={isOverLimit ? "정한 수보다 많습니다" : undefined}>
          {column.limit === undefined ? total : `${total}/${column.limit}`}
        </span>
        <button type="button" aria-label={`${column.title}에 카드 추가`} onClick={onAdd}>+</button>
      </header>
      <ul>
        {cards.map((card) => (
          <li key={card.id} className={dropAt === card.id ? "drop-before" : undefined}>
            <CardItem card={card} isDone={column.id === "done"} onOpen={() => onOpen(card.id)} onStep={(direction) => onStep(card.id, direction)} />
          </li>
        ))}
        {dropAt === "end" ? <li className="drop-end" aria-hidden="true" /> : null}
      </ul>
      {cards.length === 0 ? <p className="empty">{total === 0 ? "카드가 없습니다" : "조건에 맞는 카드가 없습니다"}</p> : null}
    </section>
  );
}
