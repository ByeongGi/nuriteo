# 주문 관리 대시보드 (Next.js App Router)

매출 현황을 보고, 주문을 검색하고 만들고 상태를 바꾸는 관리자 화면입니다.

## 어디를 보면 되나요

| 배울 것 | 파일 |
| --- | --- |
| 서버 컴포넌트에서 데이터 읽기, `Suspense` 스트리밍 | `app/page.tsx` |
| URL을 상태로 쓰는 검색, 필터, 페이지 나누기 | `app/orders/page.tsx`, `app/orders/_components/order-filters.tsx` |
| 서버 액션으로 만들기, 고치기, 지우기 | `app/orders/actions.ts` |
| `useActionState`로 입력 오류 보여 주기 | `app/orders/_components/order-form.tsx` |
| `useOptimistic`으로 먼저 화면부터 바꾸기 | `app/orders/_components/status-control.tsx` |
| 동적 경로와 `not-found` | `app/orders/[id]/` |
| 라우트 핸들러(CSV 내려받기) | `app/api/orders/export/route.ts` |
| 로딩과 오류 화면 | `app/orders/loading.tsx`, `app/error.tsx` |

## 데이터

처음 실행하면 예시 주문을 만들어 `data/orders.json`에 저장합니다. 이 파일을 지우면 처음 상태로 돌아갑니다.
실제 서비스에서는 `lib/orders.ts`의 함수만 데이터베이스 쿼리로 바꾸면 됩니다. 화면 코드는 그대로 둡니다.

로그인은 넣지 않았습니다. 공개하기 전에는 `app/orders/actions.ts`의 각 액션에서 권한을 확인하세요.
