export const COLUMNS = [
  { id: "todo", title: "할 일", limit: undefined },
  { id: "doing", title: "진행 중", limit: 3 },
  { id: "review", title: "검토", limit: 2 },
  { id: "done", title: "완료", limit: undefined }
] as const;

export type ColumnId = (typeof COLUMNS)[number]["id"];

export const PRIORITIES = { high: "높음", normal: "보통", low: "낮음" } as const;
export type Priority = keyof typeof PRIORITIES;

export type CardFields = {
  title: string;
  description: string;
  priority: Priority;
  labels: string[];
  /** YYYY-MM-DD, 정하지 않았으면 빈 문자열 */
  due: string;
};

export type Card = CardFields & { id: string };

/** 카드 내용과 순서를 나눠 두면 카드를 옮길 때 id 배열만 바뀝니다. */
export type Board = {
  cards: Record<string, Card>;
  order: Record<ColumnId, string[]>;
};
