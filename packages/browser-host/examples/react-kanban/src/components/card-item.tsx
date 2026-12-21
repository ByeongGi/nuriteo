import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent } from "react";

import type { Direction } from "../board/reducer.ts";
import { dateAfter } from "../board/seed.ts";
import { PRIORITIES } from "../board/types.ts";
import type { Card } from "../board/types.ts";

const DIRECTIONS: Partial<Record<string, Direction>> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };

/** 키보드로 다른 열에 옮기면 카드가 새로 그려지므로, 어느 카드에 초점을 돌려줄지 기억합니다. */
let movedByKeyboard: string | undefined;

type Props = { card: Card; isDone: boolean; onOpen: () => void; onStep: (direction: Direction) => void };

export function CardItem({ card, isDone, onOpen, onStep }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const isLate = !isDone && card.due !== "" && card.due < dateAfter(0);

  useLayoutEffect(() => {
    if (movedByKeyboard !== card.id) return;
    ref.current?.focus();
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpen();
      return;
    }
    const direction = DIRECTIONS[event.key];
    if (!event.altKey || direction === undefined) return;
    event.preventDefault();
    movedByKeyboard = card.id;
    onStep(direction);
  };

  return (
    // Firefox는 button을 끌 수 없어 div에 버튼 역할을 줍니다.
    <div
      ref={ref}
      role="button"
      tabIndex={0}
      className={`card ${card.priority}`}
      data-card-id={card.id}
      draggable
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight"
      onBlur={() => { if (movedByKeyboard === card.id && ref.current?.isConnected) movedByKeyboard = undefined; }}
      onClick={onOpen}
      onKeyDown={onKeyDown}
      onDragStart={(event) => {
        event.dataTransfer.setData("text/plain", card.id);
        event.dataTransfer.effectAllowed = "move";
      }}
    >
      <strong>{card.title}</strong>
      {card.description === "" ? null : <span className="description">{card.description}</span>}
      <span className="meta">
        <span className="priority">{PRIORITIES[card.priority]}</span>
        {card.labels.map((label) => <span className="label" key={label}>{label}</span>)}
        {card.due === "" ? null : <time className={isLate ? "late" : undefined} dateTime={card.due}>{card.due.slice(5).replace("-", "/")}{isLate ? " 지남" : ""}</time>}
      </span>
    </div>
  );
}
