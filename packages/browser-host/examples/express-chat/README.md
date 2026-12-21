# 실시간 채팅 서버

Express로 만든 채팅입니다. 방을 만들고, 메시지를 바로 주고받고, 서버를 다시 켜도 대화가 남습니다.
미리보기를 새 탭으로 하나 더 열어 다른 이름으로 들어가면 두 사람이 대화하는 모습을 볼 수 있습니다.

```sh
npm install
npm run dev   # src를 고치면 서버가 다시 켜집니다
npm test
```

## 살펴볼 곳

| 파일 | 내용 |
| --- | --- |
| `src/app.js` | 경로, 입력 확인, 오류 응답 |
| `src/tokens.js` | `node:crypto`의 HMAC으로 서명한 로그인 토큰 |
| `src/hub.js` | Server-Sent Events로 방마다 메시지와 접속자를 알림 |
| `src/store.js` | 방과 메시지를 파일에 저장. 임시 파일에 쓴 뒤 이름을 바꿔 도중에 꺼져도 깨지지 않습니다 |
| `src/rate-limit.js` | 한 사람이 보내는 양 제한 |
| `public/app.js` | 화면. 스트림이 끊기면 놓친 메시지부터 다시 받습니다 |

## API

| 요청 | 하는 일 |
| --- | --- |
| `POST /api/session` `{ name }` | 이름을 정하고 토큰을 받습니다 |
| `GET /api/rooms` | 방 목록 |
| `POST /api/rooms` `{ name }` | 방 만들기 |
| `POST /api/rooms/:id/messages` `{ text }` | 메시지 보내기 |
| `GET /api/rooms/:id/events?after=N` | N번 뒤의 메시지부터 스트림으로 받기 |

`/api/session`을 뺀 모든 요청에 `Authorization: Bearer <토큰>`이 필요합니다.

## 실제로 쓰려면

- 비밀번호가 없어 누구나 아무 이름으로 들어옵니다. `POST /api/session`에 본인 확인을 더하세요.
- `CHAT_SECRET` 환경 변수로 서명 키를 정하세요. 없으면 `node_modules/.cache`에 만들어 두므로, 다시 설치하면 모두 새로 들어와야 합니다.
- 서버를 여러 대로 늘리면 `src/hub.js`는 Redis 같은 메시지 중개로, `src/store.js`는 데이터베이스로 바꿔야 합니다.
