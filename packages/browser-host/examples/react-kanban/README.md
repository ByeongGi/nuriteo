# 칸반 보드

React로 만든 할 일 보드입니다. 카드를 끌어 옮기고, 고치고, 찾고, 되돌릴 수 있습니다.

```sh
npm install
npm run dev     # 개발 서버
npm test        # 보드 규칙 테스트
npm run build   # 타입 검사와 빌드
```

## 살펴볼 곳

| 파일 | 내용 |
| --- | --- |
| `src/board/reducer.ts` | 보드가 바뀌는 규칙. 화면과 떨어진 순수 함수입니다 |
| `src/board/history.ts` | 어떤 리듀서에도 실행 취소를 더하는 함수 |
| `src/board/storage.ts` | `localStorage` 저장. 읽은 값은 모양을 확인하고 씁니다 |
| `src/hooks/use-board.ts` | 리듀서, 저장, 단축키를 묶은 훅 |
| `src/components/` | 열, 카드, 편집 창, 도구 막대 |

## 조작

- 카드를 끌어 다른 열이나 카드 사이에 놓습니다.
- 키보드로는 카드에 초점을 두고 `Alt` + 방향키로 옮기고 `Enter`로 엽니다.
- `Ctrl`/`⌘` + `Z`로 되돌리고 `Shift`를 더하면 다시 실행합니다.

## 바꿔 보기

- `src/board/types.ts`의 `COLUMNS`에 열을 더하거나 `limit`으로 동시에 진행할 카드 수를 정합니다.
- `src/board/storage.ts`를 서버 API 호출로 바꾸면 여럿이 쓰는 보드가 됩니다.
