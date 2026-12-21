# 실시간 공동 편집

같은 프로젝트를 연 사람들이 같은 파일을 함께 고치고, 서로의 커서와 보고 있는 파일을 본다(#22). 이 문서는 통로, 문서 동기화, 권한, 저장과의 관계, 한계, 여러 Core 인스턴스로 늘릴 때의 선택지를 정리한다.

`apps/web/src/lib/api/collaboration-bff.ts`의 "collaboration"은 조직·팀·공유 링크 REST를 Core로 넘기는 BFF다. 실시간 편집과는 관계없다.

## 구성

```
브라우저(Studio) ──WebSocket──▶ Web(Next) ──upgrade 프록시──▶ Core /api/v1/workspaces/{owner}/{id}/projects/{project}/realtime
  StudioCollaboration                 middleware.ts                   RealtimeHub → Room(프로젝트당 하나) → 파일마다 yrs Doc
  파일마다 Y.Doc + Awareness          realtime-proxy.ts               crates/nuriteo-server/src/project/realtime/
  Monaco 바인딩
```

- **Core**(`crates/nuriteo-server/src/project/realtime/`): axum WebSocket. 프로젝트마다 방 하나를 프로세스 메모리에 둔다. 누군가 파일을 열고 있는 동안 그 파일의 Yjs 문서(`yrs`)를 메모리에 두고, 동기화 요청에 답하고, 갱신과 커서를 다른 구성원에게 전한다. 파일을 쓰지 않는다. 마지막 구독자가 닫으면 문서를 버린다.
- **Web**(`apps/web/src/middleware.ts`, `src/lib/api/realtime-proxy.ts`): 방 경로로 온 WebSocket upgrade 요청을 `NURITEO_INTERNAL_API_URL`로 rewrite한다. Next 15의 router server는 rewrite 대상이 외부 URL이면 upgrade 소켓을 그대로 프록시한다(`next/dist/server/lib/router-server.js`의 `upgradeHandler`). 브라우저는 앱 origin 하나만 알면 되고, Core를 밖에 열 필요가 없다. upgrade가 아닌 요청은 426이다.
- **Studio**(`apps/web/src/projects/studio/_utils/studio-collaboration-client.ts`, `_hooks/use-studio-collaboration.ts`, `src/projects/_utils/project-monaco-collaboration.ts`): 워크스페이스가 준비되면 방에 들어간다. 열린 탭과 방에 열린 파일(최대 `maxDocs`)마다 `Y.Doc`을 두고 Monaco 모델과 잇는다. y-monaco는 monaco-editor 0.57의 `exports`와 맞지 않고 커서 리스너가 새어서, 같은 방식의 바인딩을 직접 두었다.

## 통신 형식

- **이진 프레임**: `[u16 BE 경로 길이][UTF-8 경로][y-protocols 메시지]`. 메시지는 y-protocols의 sync(0: Step1, 1: Step2, 2: Update)와 awareness(1)다. 경로는 1024바이트 이하이고 `/`로 시작하지 않으며 빈 조각, `.`, `..`, 제어 문자를 받지 않는다.
- **텍스트 프레임(JSON)**:
  - 클라이언트 → 서버: `open`, `close`, `seeded`, `focus`, `saved{projectVersion}`. 모르는 필드는 거절한다.
  - 서버 → 클라이언트: `welcome{connectionId, self, canEdit, limits}`, `presence{members, docs}`, `opened{path, state: seed|ready|pending, epoch}`, `ready{path}`, `access{canEdit}`, `saved{by, projectVersion}`, `error{code, path}`(`READ_ONLY`, `TOO_MANY_DOCUMENTS`).

### 첫 내용(seed)

서버는 파일을 읽지 않는다. 방에 아무도 그 파일을 열지 않았을 때 처음 연 **쓰기 권한자**가 자기 로컬 초안의 내용으로 문서를 채운다(`opened{state: seed}` → 전체 상태 Update → `seeded`). 그동안 연 다른 사람은 `pending`을 받고, 채워지면 `ready`와 함께 상태를 받는다. 채우던 사람이 나가거나 권한을 잃으면 다음 쓰기 권한자에게 넘긴다. 이 파일을 가진 쓰기 권한자가 없으면 문서는 비어 있는 채로 기다린다.

### epoch

문서마다 만들 때 무작위 `epoch`을 붙인다. 다시 연결했을 때 epoch이 같으면 Step1/Step2로 끊긴 동안의 편집을 합친다. epoch이 다르면(그 사이 모두 나가서 문서가 새로 만들어짐) 예전 복제본을 버리고 새 문서를 받는다. 두 Yjs 문서가 같은 텍스트를 따로 넣으면 합칠 때 텍스트가 두 번 들어가기 때문이다.

### 커서와 접속자

awareness는 서버가 다시 쓴다. 연결마다 자기가 만든 client id(문서당 4개까지)만 바꿀 수 있고, 상태 JSON은 4 KiB 이하이며, `user` 필드는 세션의 사용자 이름·id와 사용자 id에서 정한 색으로 덮어쓴다. 다른 사람 이름으로 커서를 띄울 수 없다. `presence`는 연결마다 사용자, 쓰기 가능 여부, 보고 있는 파일(`focus`)을 알린다. 머리글의 접속자 목록에서 **따라가기**를 누르면 그 사람이 보는 파일을 연다.

## 권한

- **연결할 때**: 세션 쿠키로 인증하고(`401`), `Origin`이 `NURITEO_EXTERNAL_URL`의 origin과 정확히 같아야 하며(`403`), 프로젝트를 볼 수 없으면 `404`다. 읽기 이상이면 들어오고, 쓰기 이상이고 프로젝트가 active일 때만 `canEdit`이다.
- **연결 중**: 30초마다 다시 확인한다. 역할이 쓰기에서 읽기로 내려가면 `access{canEdit:false}`를 보내고 그 연결의 갱신을 더는 받지 않는다. 권한이 없어지면 `4403`, 세션이 끝나면(로그아웃, 만료, 다른 사용자) `4401`로 닫는다. 확인이 세 번 연달아 일시적으로 실패하면 `1011`로 닫는다. 클라이언트는 `4401`과 `4403`에서 다시 연결하지 않는다.
- **읽기 권한자**는 실시간으로 보지만 편집기가 읽기 전용이다. 서버도 읽기 권한자의 Step2와 Update를 버리고 `READ_ONLY`를 한 번 알린다. Step1(상태 요청)과 awareness는 받는다.
- **공유 링크**로 보는 사람(`/share/[token]`)은 방에 들어오지 않는다. 링크 화면은 마지막 서버 저장본을 보여 준다.
- **임베드**(`/embed/`)도 방에 들어오지 않는다. 임베드는 바깥 페이지가 embed SDK로 편집기를 조작하므로, 방에 넣으면 그 페이지가 다른 사람의 실시간 편집을 읽고 보는 사람의 쓰기 권한으로 공유 파일을 고칠 수 있다. `ProjectIdeShell`은 `embed`가 있으면 `realtime`을 무시한다.

## 제한

`RealtimeLimits::default()`(`crates/nuriteo-server/src/project/realtime/mod.rs`):

| 항목 | 기본값 | 넘으면 |
| --- | --- | --- |
| 메시지 크기 | 2 MiB | 프레임을 받지 않고 `1009` |
| 문서 크기(인코딩한 상태) | 8 MiB | `1009` |
| 방의 구성원 | 32 | upgrade 전에 `429` |
| 사용자당 연결 | 8 | upgrade 전에 `429` |
| 방의 문서 | 64 | `TOO_MANY_DOCUMENTS` |
| 연결당 문서 | 32 | `TOO_MANY_DOCUMENTS` |
| 메시지 수 | 초당 60, 한 번에 300 | `1008` |
| 바이트 | 초당 512 KiB, 한 번에 4 MiB | `1008` |
| ping / 유휴 | 20초 / 60초 | `1001` |

보낼 큐(512개)가 차는 느린 구성원은 `1013`으로 끊는다. 다른 구성원을 기다리게 하지 않기 위해서다. 형식이 틀린 프레임은 `1008`이다.

## 저장과 로컬 초안

**함께 편집하는 사람들은 공유된 하나의 내용을 고친다. 누가 "서버에 저장"을 누르든 그 공유된 내용이 새 버전이 된다.**

- 공유 문서의 내용은 각자의 로컬 초안에 그대로 들어간다. 다른 사람이 고친 내용도 내 미리보기에 보이고, 내 저장 상태는 **서버에 저장 안 됨**이 된다. 로컬 초안은 여전히 각 탭에만 있다.
- 방에 처음 연 쓰기 권한자의 로컬 초안이 그 파일의 시작 내용이다. 나중에 연 사람의 초안에 있던 다른 내용은 공유 내용으로 바뀐다. 다른 내용을 살리려면 먼저 그 내용을 서버에 저장하거나 다른 파일로 옮겨야 한다.
- 저장은 지금까지와 같은 버전 저장(ETag)이다. 저장하면 `saved`로 방에 알리고, 다른 사람의 머리글에 "OO님이 서버에 저장함 · vN"이 잠시 보인다.
- 다른 사람이 저장한 뒤 내가 저장하면 내 ETag가 오래되어 "다른 곳에서 이 프로젝트가 바뀌어…"로 묻는다. 공유한 파일의 내용은 이미 같으므로 **내 내용으로 저장**을 골라도 된다. 다만 파일 만들기·이름 바꾸기·삭제는 공유하지 않으므로(아래) 다른 사람이 그런 변경을 저장했다면 **서버 최신본 열기**가 맞다. 서버가 ETag만 보고 이 둘을 가릴 수 없어서 자동으로 고르지 않는다.

## 실행 환경은 각자

런타임(가상 커널 또는 shipped runtime), 터미널, 미리보기, `node_modules`는 사람마다, 그리고 탭마다 따로다. 같은 소스 텍스트로 각자 실행할 뿐 프로세스를 공유하지 않는다. 터미널을 공유하면 다른 사람의 브라우저에서 내 명령이 돌기 때문에 권한 경계가 흐려지고, 커널 저장소(OPFS)는 탭 하나만 잡는 배타 잠금이다(`docs/design/virtual-kernel.md`, `vk-storage:<project>`).

### 같은 브라우저의 두 번째 탭

로컬 초안의 단일 쓰기 탭 잠금(Web Lock `nuriteo:local-draft:<scope>:<project>`, `apps/web/src/runtime/local-draft-writer.ts`)은 그대로 있다. 잠금을 가진 탭만 런타임에 초안을 적용하고 서버에 저장한다. 공동 편집이 연결되어 있으면 잠금이 없는 탭도 편집기에 쓸 수 있다(머리글 **공동 편집만**). 그 편집은 방을 거쳐 잠금을 가진 탭의 초안에 들어가고, 저장은 그 탭에서 한다. 방에 연결되지 않으면 예전처럼 읽기 전용이다.

## 끊김

- 연결이 끊기면 1초에서 30초까지 늘려 가며 다시 연결한다. 끊긴 동안 고친 내용은 같은 epoch이면 다시 연결할 때 합친다.
- `4401`/`4403`이면 공동 편집을 끝내고 각자의 로컬 초안으로 계속 편집한다. 머리글에 이유를 보인다.

## 여러 Core 인스턴스

방은 Core 프로세스 메모리에 있으므로 지금은 **Core 하나**에서만 맞다. 차트와 Compose의 Core는 `replicas: 1`이다. 늘리려면 둘 중 하나가 필요하다.

1. **프로젝트로 고정 라우팅(sticky)**: 방 경로(`…/projects/{project}/realtime`)의 프로젝트 id로 해시해 같은 Core로 보낸다. Web의 rewrite 대상만 바꾸면 되고 서버 코드는 그대로다. 인스턴스가 죽으면 그 방의 구성원은 다시 연결하고, 첫 쓰기 권한자가 다시 채운다(epoch이 바뀌므로 끊긴 동안 편집은 각자 로컬 초안에만 남는다). 가장 단순하고 권장한다.
2. **PostgreSQL `LISTEN/NOTIFY`로 퍼뜨리기**: 인스턴스마다 방을 두고, Update와 awareness를 `pg_notify('realtime:<project>', …)`로 다른 인스턴스에 전한다. NOTIFY 페이로드는 8000바이트 이하라서 큰 갱신은 테이블에 쓰고 id만 알려야 하고, epoch과 seed를 인스턴스 사이에서 맞춰야 한다(첫 seed를 advisory lock으로 정하는 식). 운영 부담이 커서 1로 부족할 때만 고려한다.

## 시험

- `cargo +1.97.1 test -p nuriteo-server --lib realtime`: 프레임 해석, 방(seed, 읽기 전용, 문서 크기, awareness 위조), 속도 제한.
- `crates/nuriteo-server/tests/fixtures/postgres-project-realtime/run.sh`: 실제 PostgreSQL로 인증(401), Origin(403), 외부인(404), upgrade 아님(422), 접속자 이름, seed/pending/ready, 읽기 권한자 `READ_ONLY`, 사용자당 연결 수(429), 역할 강등, 권한 회수(4403), 로그아웃(4401), 큰 메시지, 속도 제한, 잘못된 경로.
- `pnpm --filter @nuriteo/web test:realtime-browser`(위 스크립트의 `browser`): Chromium 세 컨텍스트(쓰기 권한자 둘, 읽기 권한자 하나)가 실제 Core 방에서 같은 파일을 고치며 서로의 편집, 동시 편집 수렴, 원격 커서와 이름, 읽기 권한자의 편집 불가를 확인한다.
