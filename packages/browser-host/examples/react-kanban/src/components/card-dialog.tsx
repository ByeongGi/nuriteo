import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";

import { PRIORITIES } from "../board/types.ts";
import type { Card, CardFields, Priority } from "../board/types.ts";

type Props = {
  /** 없으면 새 카드 */
  card?: Card;
  onSave: (fields: CardFields) => void;
  onRemove: () => void;
  onClose: () => void;
};

export function CardDialog({ card, onSave, onRemove, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const title = text("title");
    if (title === "") {
      setError("제목을 입력하세요.");
      return;
    }
    onSave({
      title,
      description: text("description"),
      priority: text("priority") as Priority,
      labels: [...new Set(text("labels").split(",").map((label) => label.trim()).filter(Boolean))],
      due: text("due")
    });
  };

  return (
    // Esc로 닫을 때는 React가 창을 없애도록 기본 동작을 막습니다.
    <dialog ref={ref} aria-labelledby="dialog-title" onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <form onSubmit={submit} noValidate>
        <h2 id="dialog-title">{card === undefined ? "새 카드" : "카드 고치기"}</h2>
        <label>
          제목
          <input name="title" defaultValue={card?.title} maxLength={80} autoFocus aria-invalid={error !== undefined} aria-describedby={error === undefined ? undefined : "title-error"} />
        </label>
        {error === undefined ? null : <p className="error" id="title-error" role="alert">{error}</p>}
        <label>
          설명
          <textarea name="description" defaultValue={card?.description} rows={4} />
        </label>
        <div className="row">
          <label>
            우선순위
            <select name="priority" defaultValue={card?.priority ?? "normal"}>
              {Object.entries(PRIORITIES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label>
            마감일
            <input name="due" type="date" defaultValue={card?.due} />
          </label>
        </div>
        <label>
          라벨 (쉼표로 나눔)
          <input name="labels" defaultValue={card?.labels.join(", ")} />
        </label>
        <footer>
          {card === undefined ? null : <button className="danger" type="button" onClick={onRemove}>삭제</button>}
          <button type="button" onClick={onClose}>취소</button>
          <button className="primary" type="submit">저장</button>
        </footer>
      </form>
    </dialog>
  );
}
