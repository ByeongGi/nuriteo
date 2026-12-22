import type { Board, Card } from "./types.ts";

/** 오늘에서 `days`일 뒤의 날짜. 사용자의 시간대를 따릅니다. */
export function dateAfter(days: number, now = new Date()): string {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

export function seedBoard(): Board {
  const cards: Card[] = [
    { id: "seed-1", title: "결제 실패 안내 문구 정리", description: "카드사 오류 코드별로 사용자가 할 일을 알려 줍니다.", priority: "high", labels: ["결제", "문구"], due: dateAfter(2) },
    { id: "seed-2", title: "검색 결과 정렬 추가", description: "최신순, 가격순, 인기순을 지원합니다.", priority: "normal", labels: ["검색"], due: dateAfter(7) },
    { id: "seed-3", title: "빈 장바구니 화면", description: "", priority: "low", labels: ["디자인"], due: "" },
    { id: "seed-4", title: "주문 목록 느린 쿼리 개선", description: "주문이 많은 계정에서 3초 넘게 걸립니다. 색인을 먼저 확인합니다.", priority: "high", labels: ["성능", "결제"], due: dateAfter(-1) },
    { id: "seed-5", title: "회원 가입 단계 줄이기", description: "주소 입력은 첫 주문 때로 미룹니다.", priority: "normal", labels: ["디자인"], due: dateAfter(4) },
    { id: "seed-6", title: "이미지 지연 로딩", description: "첫 화면 밖의 상품 이미지는 나중에 불러옵니다.", priority: "normal", labels: ["성능"], due: dateAfter(1) },
    { id: "seed-7", title: "배송 조회 링크 연결", description: "", priority: "low", labels: ["배송"], due: "" }
  ];
  return {
    cards: Object.fromEntries(cards.map((card) => [card.id, card])),
    order: { todo: ["seed-1", "seed-2", "seed-3"], doing: ["seed-4", "seed-5"], review: ["seed-6"], done: ["seed-7"] }
  };
}
