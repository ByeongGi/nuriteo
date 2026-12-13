# 가상 커널 추후 과제

가상 커널([설계](virtual-kernel.md))에서 지금 하지 않고 뒤로 미룬 일을 적는다. 각 항목은 누가 하는지, 언제 필요한지, 무엇을 하면 끝나는지를 담는다. 끝난 항목은 이 문서에서 지운다.

## 1. 런타임 origin 배포 준비

**담당.** 운영자. 외부 자원(도메인, DNS, 인증서)을 사고 설정하는 일이라 코드 변경으로 대신할 수 없다.

**언제 필요한가.** `NURITEO_VIRTUAL_KERNEL=1`을 켠 채 다른 사람이 접속하는 서버에 배포할 때만 필요하다. 다음 경우에는 필요 없다.

- 플래그를 끈 제품 경로. 이 항목의 어떤 것도 Web의 동작을 바꾸지 않는다.
- 로컬 개발. 루프백 애플리케이션 URL과 `.localhost` 런타임 도메인(예: `runtime.localhost`)은 와일드카드 확인과 런타임 키 없이 동작한다.
- CI. 위와 같은 로컬 구성으로 돈다.

**왜 필요한가.** 커널은 npm 패키지 같은 남의 코드를 사용자 브라우저에서 실행한다. 그 코드가 애플리케이션과 같은 사이트(같은 등록 도메인)에 있으면 애플리케이션으로 쿠키가 실린 same-site 요청을 보낼 수 있고, 부모 도메인에 쿠키를 심을 수 있고, 렌더러 프로세스를 공유할 수 있다. 별도 등록 도메인에 두면 브라우저가 런타임 프레임을 cross-site로 다뤄 쿠키를 주지 않고 프로세스를 나눈다. 자세한 근거는 [`deploy/compose/README.md`](../../deploy/compose/README.md)의 "Why the runtime domain must be a separate registrable domain"에 있다.

**할 일.** 절차와 명령은 [`deploy/compose/README.md`](../../deploy/compose/README.md)의 "Operator steps"가 기준이다. 여기서는 순서만 적는다.

1. 애플리케이션과 다른 등록 도메인을 등록한다. 마지막 두 DNS 레이블이 애플리케이션과 달라야 한다.
2. 런타임과 Preview 베이스 도메인의 와일드카드 DNS 레코드를 리버스 프록시로 향하게 한다.
3. 두 와일드카드의 인증서를 받는다. ACME는 와일드카드를 DNS-01 챌린지로만 발급하므로 DNS 제공자의 API 토큰이 필요하다.
4. 리버스 프록시가 `Host` 헤더를 유지한 채 두 와일드카드를 Web으로 보내게 한다.
5. 런타임 서명 키를 새로 만든다. Preview 서명 키와 같으면 Web이 거부한다.
6. `compose.virtual-kernel.yaml`을 Compose 명령에 더하고 런타임 변수를 설정한다. Kubernetes는 Helm 차트의 `virtualKernel.*` 값을 쓴다.
7. 문서의 확인 표를 모두 통과한 뒤 `NURITEO_RUNTIME_WILDCARD_READY=true`를 켠다.

**완료 조건.** 7번의 확인 표가 모두 기대값을 내고, 배포된 Studio에서 터미널이 열리고 미리보기가 뜬다.

**규모.** 손이 가는 시간은 반나절 안팎으로 추정한다. 측정한 값은 아니다. 도메인 구매와 DNS 전파에서 기다림이 생길 수 있다. Public Suffix List 등재는 몇 주가 걸리지만 선택 사항이다.

## 2. 결정이 필요한 것

### 2.1 런타임 도메인 요건 완화 여부

지금 Web은 런타임 도메인이 애플리케이션과 같은 등록 도메인이면 커널을 띄우지 않는다. 애플리케이션의 서브도메인(예: `run.example.com`)을 허용하는 옵션을 두면 1번 항목의 도메인 구매가 없어진다. 그 대신 게스트 코드가 애플리케이션과 same-site가 된다. 세션과 CSRF 쿠키는 `__Host-` 접두사로 보호되지만 나머지 same-site 권한은 남는다.

현재 방침은 요건 유지다. 완화한다면 기본값이 꺼진 명시적 옵션이어야 하고, 보안 정책을 낮추는 변경이므로 소유자의 승인이 먼저다.

### 2.2 빌드 산출물의 워크스페이스 동기화

워크스페이스와 커널 사이 동기화에서 빠지는 디렉터리는 `node_modules`와 `.git`뿐이다(`apps/web/src/runtime/kernel/workspace-sync.ts`의 `KERNEL_ONLY`). `.next` 같은 빌드 산출물은 서버 워크스페이스로 올라간다. 산출물은 커널에서 다시 만들 수 있으므로 빼는 쪽이 낫다고 보지만, 동기화 양이 얼마나 줄어드는지는 재지 않았다. 빼기 전에 어떤 이름을 뺄지(`.next`, `dist`, `.vite` 등)와 사용자가 산출물을 워크스페이스에서 볼 필요가 있는지를 정해야 한다.

## 3. 지켜볼 업스트림 이슈

- <https://github.com/swissspidy/sandburg/issues/289>
- <https://github.com/swissspidy/sandburg/issues/291>

답이 오면 관련 우회 코드를 걷어낼 수 있는지 다시 본다.

## 4. 남은 측정

설계 문서 12.2절 표에서 `pollIntervalMs: 100` 열과 메모리, 워커 수 행은 부하가 높던 때(`9243b459`)의 값이다. 이 값을 재는 도구는 `main`에 없다. `pnpm test:next-chrome`과 `pnpm test:next-turbopack-chrome`은 시간만 출력한다. 다시 재려면 폴링 간격을 바꾼 픽스처와 렌더러의 `phys_footprint`, 워커 수를 읽는 도구가 필요하다.

## 5. 타이머에 기대는 시험

`apps/web/test/preview/preview-service-worker.test.ts`는 `MessagePort`로 메시지를 보낸 뒤 `setTimeout(resolve, 0)` 한 번을 기다리고 도착을 단언한다. 이 대기가 다섯 곳에 있다. 포트 메시지가 타이머보다 먼저 도착한다는 보장이 없어서, `bcb9b44b`의 CI Fast에서 76행의 단언이 `0 !== 1`로 한 번 실패했다. 그 커밋은 문서만 바꿨다. 가상 커널과 무관한 Preview 서비스 워커의 시험이다. 고칠 때는 타이머 대신 기대한 메시지가 도착할 때까지 기다리게 한다.
