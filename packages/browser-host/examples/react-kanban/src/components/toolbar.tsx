import type { Filters } from "../board/filters.ts";
import { PRIORITIES } from "../board/types.ts";

type Props = {
  filters: Filters;
  labels: string[];
  canUndo: boolean;
  canRedo: boolean;
  onFilters: (filters: Filters) => void;
  onUndo: () => void;
  onRedo: () => void;
  onReset: () => void;
};

export function Toolbar({ filters, labels, canUndo, canRedo, onFilters, onUndo, onRedo, onReset }: Props) {
  return (
    <header className="toolbar">
      <h1>칸반 보드</h1>
      <input type="search" aria-label="카드 검색" placeholder="카드 검색" value={filters.query} onChange={(event) => onFilters({ ...filters, query: event.target.value })} />
      <select aria-label="우선순위" value={filters.priority} onChange={(event) => onFilters({ ...filters, priority: event.target.value as Filters["priority"] })}>
        <option value="all">모든 우선순위</option>
        {Object.entries(PRIORITIES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <select aria-label="라벨" value={filters.label} onChange={(event) => onFilters({ ...filters, label: event.target.value })}>
        <option value="">모든 라벨</option>
        {/* 고른 라벨을 쓰는 카드가 없어져도 무엇으로 거르는 중인지 보이게 합니다. */}
        {[...new Set(filters.label === "" ? labels : [...labels, filters.label])].map((label) => <option key={label}>{label}</option>)}
      </select>
      <div className="actions">
        <button type="button" disabled={!canUndo} onClick={onUndo}>되돌리기</button>
        <button type="button" disabled={!canRedo} onClick={onRedo}>다시 실행</button>
        <button type="button" onClick={onReset}>처음으로</button>
      </div>
    </header>
  );
}
