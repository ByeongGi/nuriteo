# 가상 커널 설계

이 문서는 NURITEO가 브라우저 탭 안에서 실제 npm, Vite, Next.js를 돌리는 데 쓰는 가상 커널을 설명한다. 기준은 `main`의 코드다. 각 절은 시스템이 지금 어떻게 동작하는지와 그렇게 만든 이유를 적는다. 수치에는 무엇을 무엇으로 쟀는지를 붙인다. 코드나 실행으로 확인하지 않은 판단에는 "추론"이라고 쓴다.

## 1. 목적과 범위

### 1.1 문제

브라우저 안의 개발 환경이 실제 도구를 고치지 않고 돌리려면 OS 상태의 주인이 하나여야 한다. 편집기, 터미널, 개발 서버가 같은 파일을 보아야 한다. `child_process`는 실제 프로세스를 만들고, `net`은 실제 소켓을 열고, `fs.watch`는 다른 프로세스의 쓰기를 알아야 한다. 이 설계는 그 주인을 Linux 시스템 콜 모양의 Rust 커널 하나로 둔다. 게스트 프로세스는 각자 Web Worker에서 돌고, 시스템 콜로만 OS 상태에 닿는다.

### 1.2 제약

- **JS는 브라우저의 JS 엔진에서 실행한다.** JS 엔진째 에뮬레이션하는 방식(unkernel)은 이전 비교 실험에서 JS가 네이티브보다 10~70배 느렸다.
- **라이선스는 Apache-2.0이다.** Linux의 코드는 가져오지 않는다. Linux는 동작의 기준으로만 쓴다.
- **같은 커널이 wasm과 네이티브로 빌드된다.** 브라우저는 wasm을 쓰고, 실제 Linux와의 대조 시험은 네이티브 빌드를 쓴다.
- **Chrome 전용이다.** 커널과 프로세스가 `SharedArrayBuffer`와 `Atomics.wait`으로 말하므로 페이지가 교차 출처 격리(COOP `same-origin`, COEP `require-corp`) 상태여야 한다.
- **나중에 다른 실행기를 붙일 자리가 있어야 한다.** 다시 빌드한 네이티브 프로그램(wasm)과 CPU 번역기가 같은 커널의 시스템 콜을 쓸 수 있어야 한다.

### 1.3 목표와 현재 상태

"Linux처럼 동작한다"를 통과 기준으로 정하고 단계별로 나눈다.

| 단계 | 통과 기준 | 상태 |
|---|---|---|
| G1 | 실제 npm CLI와 Vite가 고치지 않고 동작한다 | 동작한다. `pnpm test:npm-chrome`, `pnpm test:preview-vite-chrome`, `pnpm test:module-loader-vite` |
| G2 | 실제 Next.js의 dev, build, start가 동작한다 | 동작한다. 묶음기 기본값은 webpack이다(8.5.9절). `pnpm test:next-chrome`, `pnpm test:next-default-chrome` |
| G3 | 다시 빌드한 C, Rust 프로그램(git 등)이 동작한다 | WASI preview 1 명령이 프로세스로 돈다(`pnpm test:processes`, `pnpm test:processes-chrome`, Studio 터미널은 `pnpm test:kernel-terminal-chrome`). Linux ABI는 WALI이고, wali-musl로 링크한 C 프로그램이 소켓과 시그널 처리기까지 호스트와 같은 결과를 낸다(`pnpm test:wali`). 프로세스 생성과 git은 아직이다([계획](virtual-kernel-g3.md)) |
| G4 | CPU 번역기를 거친 Linux 바이너리가 동작한다 | riscv64 바이너리가 해석기로 돌고, 자주 도는 코드는 wasm으로 번역된다(`pnpm test:elf-jit`). Alpine의 정적 busybox가 `fork`와 `exec`로 셸 스크립트를 돌리고, 동적 링커가 공유 libc를 올리고, 스레드가 돈다(`pnpm test:elf`, `pnpm test:processes-chrome`). Studio 터미널에서도 실행된다(`pnpm test:kernel-terminal-chrome`). x86-64 바이너리와 바이너리를 받는 경로는 없다([계획](virtual-kernel-g4.md)) |

G1에는 눈에 덜 띄는 요구가 들어 있다. Vite 8은 Rolldown을 쓰고, 이 환경에서 Rolldown은 wasm 바인딩(`@rolldown/binding-wasm32-wasi`)으로 돈다. 그 바인딩이 `node:wasi`와 `worker_threads`를 쓰므로 둘 다 G1의 범위다.

### 1.4 하지 않는 것

커널 모듈과 장치 드라이버는 하지 않는다. 시스템 콜 표는 이런 호출들(`init_module` 등)을 `not_planned`로 적는다(`packages/protocol/syscall-status.md`).

## 2. 구조

### 2.1 무엇이 어디서 도는가

Studio 제품에서의 배치다. 출처 셋의 이유는 10.2절에 있다.

| 조각 | 도는 곳 | 하는 일 |
|---|---|---|
| Studio 편집기, 터미널 UI, `StudioKernel`, `FramedWorkbench` | 앱 출처의 페이지 | 사용자 세션과 API를 쓴다. 작업 공간 파일을 커널과 맞춘다. 커널에는 런타임 프레임 프로토콜로만 말한다 |
| 런타임 프레임(`kernel-frame-main.ts`), `KernelWorkbench` | 런타임 출처의 보이지 않는 iframe | 커널 워커를 띄우고 터미널, 파일 접근, 감시, 넷 포트를 앱에 내준다 |
| 커널 워커 | 런타임 프레임이 만든 전용 워커 하나 | 커널 wasm(`kernel-wasm`), 채널 서버(`KernelServer`), 커널 호스트, 저장소 장치, 바깥 연결 중계(`FetchRelay`), 안으로 들어오는 연결(`InboundNet`) |
| 프로세스 워커 | 게스트 프로세스나 스레드마다 하나. 커널 워커가 만든다 | 실행기와 프로그램(셸, 코어 유틸리티, Node 계층) |
| 모듈 도우미 워커(`ModuleHost`)와 모듈 서비스 워커 | 런타임 출처. 도우미는 페이지마다 하나, 서비스 워커는 프로세스 워커 URL을 범위로 둔다 | 게스트의 ES 모듈을 커널 파일에서 해석하고 변환해 내준다 |
| 미리보기 문서와 미리보기 서비스 워커 | 포트마다 미리보기 출처의 iframe | 게스트 HTTP 서버의 응답을 문서로 보인다 |

### 2.2 계층과 소유

| 계층 | 가진 것 | 모르는 것 |
|---|---|---|
| `crates/system-core` | 파일, 프로세스, 디스크립터, 파이프, 소켓, PTY, 시그널, 대기열. 모든 OS 규칙 | 브라우저, 전송, 워커 |
| `crates/system-storage` | `/`의 영속 형식(팩, 저널, 체크포인트)과 메모리 저장소 | 경로 해석, 권한, 프로세스 |
| `crates/kernel-wasm` | wasm 내보내기, 호스트 가져오기, 저장소 장치 연결 | OS 규칙 |
| `packages/protocol` | 시스템 콜 표의 생성물, 프레임, 채널, `sys.*` 클라이언트 | OS 규칙 |
| `packages/browser-host/src/kernel` | 커널 호스트. 채널 서버, 프로세스 워커, 저장소 장치, 중계, 넷 포트 | OS 규칙 |
| `packages/process-runtime` | 실행기, 셸, 코어 유틸리티 | 다른 프로세스의 상태 |
| `packages/node-layer` | Node의 `lib/`, `internalBinding` 구현, `node-native.wasm` | OS 상태 |
| `packages/module-loader` | 모듈 해석, 제공 시점 변환, 네이티브 패키지 대체표 | OS 상태 |
| `apps/web/src/runtime/kernel` | 런타임 출처, 런타임 프레임 프로토콜, 작업 공간 동기화, 미리보기 창 | 커널 내부 |

OS 규칙은 `system-core` 한 곳에만 있다. 나머지 계층은 그 규칙을 옮기거나 부르는 얇은 층이다.

### 2.3 키 입력에서 시스템 콜까지

1. 사용자가 Studio 터미널에 글자를 친다. 앱 페이지의 `FramedWorkbench`가 런타임 프레임 포트로 `terminal-input`을 보낸다.
2. 런타임 프레임의 `KernelTerminal`이 그 바이트를 PTY 마스터에 `write`한다. 런타임 프레임은 커널에게 프로세스 하나(페이지 프로세스)이고, 그 채널에 비동기 클라이언트(`AsyncClient`)로 요청을 쓴다.
3. 커널 워커의 `KernelServer`가 초인종의 대기 비트로 요청이 있는 채널을 찾고, 프레임을 커널 wasm에 넘긴다. 커널은 `Kernel::submit`으로 호출을 처리한다. 줄 규칙(line discipline)이 바이트를 입력 큐에 넣고, `^C`이면 포그라운드 그룹에 `SIGINT`를 보낸다.
4. PTY 슬레이브에서 `read`로 재워 둔 셸의 호출이 깨어난다. 커널은 결과를 셸 채널의 슬롯에 쓰고 깨운다. 셸의 프로세스 워커는 돌다가 `Atomics.wait`으로 기다리던 중이었다.
5. 셸이 명령을 실행하면 `nuriteo_spawn`을 부른다. 커널은 프로세스 항목을 만들고 `Host::start_process`를 부른다. 커널 호스트가 미리 띄워 둔 프로세스 워커 하나에 채널을 주고 프로그램을 시작한다.
6. 프로그램이 표준 출력에 쓰면 바이트가 PTY 마스터로 간다. `KernelTerminal`의 읽기 루프가 받아 런타임 프레임 포트의 `output` 사건으로 앱에 보낸다.

### 2.4 미리보기에서 게스트 서버까지

1. 게스트의 개발 서버가 `listen`하면 커널이 포트 사건을 낸다. 런타임 프레임이 앱에 `port` 사건을 보내고, Studio가 그 포트의 미리보기 출처(`r-<서명>-p<포트>`) iframe을 연다.
2. 미리보기 출처의 서비스 워커가 문서 요청을 가로챈다. 커널에 닿을 포트가 없으면 미리보기 문서가 앱에 하나를 청한다. 앱은 자기가 만든 미리보기 출처인지 확인하고, 런타임 프레임에 그 포트 하나에만 묶인 넷 포트를 받아 건넨다.
3. 서비스 워커가 그 넷 포트로 연결을 열고 HTTP/1.1 요청 바이트를 쓴다. 커널 워커의 `InboundNet`이 `Kernel::net_accept`로 리스너의 백로그에 연결을 넣고, 바이트는 `net_give`와 `net_take`로 오간다.
4. 서비스 워커가 응답을 다 모으지 않고 `ReadableStream`으로 흘려 `Response`를 만든다.

## 3. 주요 결정과 이유

- **커널은 Linux 모양이다.** 시스템 콜 번호, 구조체 배치, 오류 번호를 aarch64 Linux에서 가져온다. 이유는 셋이다. 의미의 기준이 있으므로 같은 시스템 콜 열을 실제 Linux에서 돌려 결과를 대조할 수 있다(13.1절). Node와 libuv, 셸, npm이 가정하는 OS가 Linux다. 나중의 wasm libc와 aarch64 번역기가 시스템 콜을 변환 없이 넘길 수 있다. 자체 모양의 고수준 명령(`fs.open`, `pty.read` 같은)을 늘리는 길은 처음에는 빠르지만, 의미의 기준이 없어 대조할 수 없고 다른 실행기마다 번역 계층이 따로 필요하다.
- **커널은 하나이고 커널 워커 하나에서 돈다.** OS 상태를 쓰는 곳이 하나라서 잠금이 없고 상태가 갈라지지 않는다. 대가는 모든 시스템 콜이 차례로 처리된다는 것이다(15절).
- **프로세스마다 워커 하나다.** 게스트의 무한 루프가 탭을 멈추지 않고, 브라우저가 코어를 나눈다. `SIGKILL`은 워커를 끝내는 것으로 구현할 수 있다.
- **시스템 콜은 동기다.** Node의 `readFileSync`, `spawnSync`처럼 멈추는 API가 있으므로 호출자는 공유 메모리의 응답을 `Atomics.wait`으로 기다린다. 처리기는 멈추지 않는다. 기다려야 하는 호출은 재워 두었다가 조건이 풀리면 다시 실행한다(6.5절).
- **프로세스 생성은 `fork`가 아니라 `spawn`이다.** 실행 중인 JS 스택은 복제할 수 없다(8.2절).
- **Node의 `lib/`를 고치지 않고 쓴다.** Node API를 다시 쓰면 동작의 기준이 우리 코드가 된다. Node 자신의 JS를 쓰면 기준이 Node이고, 일의 모양은 `internalBinding`을 시스템 콜 위에 구현하는 것으로 바뀐다. Node 판을 올리는 일은 다시 들여오는 일이고, Node 자신의 테스트를 그대로 돌릴 수 있다(8.5.1절).
- **C 라이브러리도 Node가 싣는 그것을 wasm으로 넣는다.** 압축, HTTP 해석, HTTP/2, 암호, TLS는 Node 타르볼의 zlib, llhttp, nghttp2, OpenSSL을 `node-native.wasm` 하나로 빌드한다. 결과와 오류 문자열이 호스트 Node와 바이트 단위로 같아진다. 브라우저의 압축과 암호 API는 비동기뿐이라 Node의 동기 API를 채우지 못한다.
- **ES 모듈은 브라우저가 연결한다.** Node의 ESM 연결은 V8의 모듈 API에 묶여 있어 워커에서 쓸 수 없다. 브라우저의 네이티브 `import()`는 순환, 살아 있는 바인딩, 최상위 `await`을 엔진의 의미 그대로 지킨다(8.5.4절).
- **바깥으로 나가는 TLS는 다리다.** 페이지는 임의의 TCP 연결을 열 수 없고 TLS 소켓도 없다. 브라우저의 `fetch`는 TLS와 인증서 검증을 하지만 바이트 스트림을 주지 않는다. 그래서 게스트가 바깥 호스트로 여는 TLS 연결은 평문 HTTP/1.1로 커널 워커의 중계에 가고, 중계가 요청마다 `fetch`를 부른다(9.1절). 커널 안의 연결은 실제 TLS다.
- **게스트 코드는 앱과 다른 사이트에서 돈다.** Node 계층은 샌드박스가 아니다. 커널 전체를 프로젝트마다 하나인 런타임 출처로 옮겨, 계층이 뚫려도 앱의 쿠키, 저장소, 메모리에 닿지 않게 한다(10.2절, 11절).
- **플랫폼은 `linux`, 아키텍처는 `wasm32`로 보고한다.** npm이 이 값을 보고 wasm 바인딩을 스스로 고른다(5.1절).

## 4. 용어

| 용어 | 뜻 |
|---|---|
| 커널 | `system-core`의 `Kernel`. 브라우저에서는 `kernel-wasm`으로 빌드한 wasm 인스턴스 하나 |
| 커널 워커 | 커널 wasm과 채널 서버가 도는 전용 워커. 페이지마다 하나 |
| 커널 호스트 | 커널 워커 안에서 `Host` 트레이트를 채우는 TypeScript 코드(`KernelHost`, `ProcessHost`) |
| 게스트 | 커널 위의 프로세스로 도는 프로그램과 그 코드. npm, Vite, 사용자 프로젝트가 모두 게스트다 |
| 프로세스 워커 | 게스트 프로세스 하나, 또는 그 프로세스의 스레드 하나를 돌리는 워커 |
| 실행기 | 프로세스 워커 안에서 프로그램을 골라 시작하는 코드(`packages/process-runtime/src/runner.ts`) |
| 페이지 프로세스 | 실행기 없이 페이지나 런타임 프레임이 직접 시스템 콜을 부르는 프로세스. 파일 접근과 터미널이 쓴다 |
| 프레임 | 시스템 콜 요청 하나의 바이트 배치(5.3절) |
| 채널 | 태스크 하나와 커널 사이의 `SharedArrayBuffer`. `sync`와 `park` 두 슬롯을 갖는다 |
| 초인종 | 커널 워커를 깨우는 공용 `SharedArrayBuffer`. 채널마다 대기 비트 하나를 갖는다 |
| Node 계층 | Node의 `lib/`와 그 아래의 `internalBinding` 구현(`packages/node-layer`) |
| 컨텍스트 프레임 | `AsyncLocalStorage`의 값들이 담긴, 지금 실행 중인 비동기 컨텍스트(8.5.5절) |
| `node-native.wasm` | Node 타르볼의 C 라이브러리를 묶은 wasm 모듈 |
| 중계 | 커널 워커의 `FetchRelay`. 게스트가 커널 밖으로 연 연결을 브라우저 `fetch`로 바꾼다 |
| 다리 | 바깥 호스트로 가는 게스트의 TLS를 중계로 넘기는 `tls_wrap`의 모드 |
| 앱 출처 | Studio가 도는 출처 |
| 런타임 출처 | 프로젝트마다 하나인 `k-<이름표>.<런타임 도메인>`. 커널, 프로세스 워커, OPFS 저장소가 있다 |
| 런타임 프레임 | 앱 페이지 안에서 런타임 출처의 문서를 싣는 보이지 않는 iframe |
| 미리보기 출처 | 게스트 포트마다 하나인 출처. 제품은 `r-<서명>-p<포트>`, 실험 하네스는 `p<포트>.preview.localhost` |
| 넷 포트 | 커널 워커가 내주는 `MessagePort`. 그 위로 게스트 리스너에 연결을 연다 |
| 호스트 Node | 개발 기기에서 직접 도는 Node. 대조 시험의 기준이다 |

## 5. 시스템 콜 ABI

### 5.1 번호, 구조체, 오류, 플랫폼 정체성

- **번호.** Linux의 범용 시스템 콜 표(aarch64가 쓰는 표)를 쓴다. `openat`, `read`, `epoll_pwait` 같은 호출이 그 표의 번호 그대로다.
- **구조체.** `stat`, `dirent64`, `termios`, `sockaddr`, `epoll_event`, `timespec` 등의 바이트 배치가 aarch64 Linux와 같다. 기준은 Linux 커널 헤더다. `crates/system-conformance/tests/abi_matches_libc.rs`가 `libc` 크레이트의 aarch64 Linux 정의와 하나씩 대조한다. libc와 커널의 값이 다르면 커널을 따른다. `O_LARGEFILE`이 그런 예다.
- **오류.** 반환값이 음수이면 `-errno`이고 값은 Linux와 같다. 처리기가 `Errno`를 직접 돌려준다.
- **확장.** Linux에 없는 호출은 `0x8000`부터 둔다. `nuriteo_readfile`(`openat`, `fstat`, `read`, `close`를 한 번의 왕복으로), `nuriteo_writefile`(`O_TRUNC`로 열고 쓰고 닫기를 한 번에. 편집기가 저장할 때 쓴다. 파일을 지켜보는 프로그램은 변경을 한 번만 듣고 빈 파일을 보지 않는다), `nuriteo_spawn`(8.2절), `nuriteo_sigtake`(8.4절), `nuriteo_fcntl_lock`(`fcntl`의 레코드 잠금 세 명령. `struct flock`을 값으로 받는다), `nuriteo_fork`와 `nuriteo_exec`(CPU 번역기 안의 프로그램이 부르는 `fork`와 `execve`. [G4 계획](virtual-kernel-g4.md) 4절), `nuriteo_shared_map`, `nuriteo_shared_ready`, `nuriteo_shared_refill`, `nuriteo_shared_unmap`(프로세스들이 함께 보는 메모리의 페이지를 받고, 파일에서 채웠다고 알리고, 길어진 파일의 것을 묻고, 놓는다. [공유 메모리](shared-memory.md)), `nuriteo_mapped`, `nuriteo_map_read`, `nuriteo_map_write`, `nuriteo_map_path`, `nuriteo_map_cuts`(파일을 매핑했다고 알리고, 매핑한 주소로 그 파일을 읽고 쓰고 이름을 묻고, 짧아진 것을 듣는다. [주소 공간](address-space.md) 9절), `nuriteo_fault`(CPU 번역기 안의 프로그램이 폴트를 냈을 때 그 스레드에 `SIGSEGV`, `SIGILL`, `SIGTRAP` 같은 시그널을 주소와 함께 보낸다), `nuriteo_netdevice`(소켓의 `SIOCGIF` 계열 `ioctl`. `struct ifreq`를 읽고 쓰는 인자 대신 인터페이스 이름을 받고 `ifreq`를 돌려준다)가 있다.

**플랫폼 정체성은 ABI와 따로 정한다.** 구조체 배치는 aarch64이지만 Node가 보고하는 아키텍처는 `wasm32`다. 이 값들은 실제 npm과 Vite로 정했다(P6 실험, 호스트 Node 24.17과 npm 11.13).

| 값 | 보고값 | 이유 |
|---|---|---|
| `process.platform`, `os.platform()` | `linux` | Vite와 Rolldown이 동작한다. `darwin`이면 네이티브 `fsevents`가 끌려온다 |
| `process.arch`, `os.arch()` | `wasm32` | npm이 설정 없이 `@rolldown/binding-wasm32-wasi` 같은 wasm 바인딩을 고른다. `x64`로 보고하면 libc 정보가 없어 Rolldown 바인딩을 하나도 설치하지 않았다 |
| libc | 보고하지 않는다(`process.report`의 헤더에 `glibcVersionRuntime`이 없다) | npm이 `-gnu`, `-musl` 네이티브 패키지를 모두 거른다 |
| `uname`의 machine | `wasm32` | `process.arch`와 같은 값이다(`crates/system-core/src/identity.rs`). CPU 번역기 안의 프로그램에는 실행기가 `riscv64`로 고쳐 준다 |
| `process.versions.webcontainer` | 없다 | 있으면 Rolldown이 실행 중에 `pnpm`으로 바인딩을 받으려 한다 |

값은 `packages/node-layer/src/run-node.ts`와 `bindings/process.ts`가 정한다.

### 5.2 표 하나에서 생성한다

`packages/protocol/syscalls.json`이 유일한 출처다. 시스템 콜 309개를 담고, 지금 113개가 구현되어 있고 181개는 `ENOSYS`, 15개는 계획 없음이다. 표는 번호와 이름만이 아니라 인자마다 방향(입력, 출력, 양방향), 크기의 출처(다른 인자, 반환값, `ioctl` 요청 번호), 중첩 포인터(`iovec` 배열, `msghdr`, `argv`)를 기술한다. 포인터를 오프셋으로 바꾸는 규칙(5.3절)만으로는 중첩 구조를 옮길 수 없기 때문이다.

생성기 `tooling/generators/generate-protocol.ts`, `generate-sys.ts`, `generate-kernel-channel.ts`가 표에서 다음을 만든다.

- Rust의 `Syscall` 열거형, 상수, 구조체 배치(`crates/system-core/src/abi/generated.rs`)
- TypeScript의 `sys.*` 함수와 구조체 인코더(`packages/protocol/src/sys/generated.ts`)와 프레임 상수(`kernel-channel/generated.ts`)
- 구현 상태표(`packages/protocol/syscall-status.md`)

생성물이 표와 어긋나면 `pnpm check:protocol`이 실패하고, CI의 빠른 작업이 이를 돌린다. 새 시스템 콜을 더하는 사람은 표에 한 줄을 넣고, 처리기 하나와 대조 스크립트를 쓴다. 실행 중 `ENOSYS`가 나면 커널이 번호별로 센다(`Kernel::enosys_counts`). 다음에 구현할 호출을 이 기록으로 정한다.

TypeScript 쪽 상수(`O_CREAT` 등)도 표에서만 온다. 호스트 운영체제의 상수가 섞이면 의미가 깨진다. 실험 중 macOS의 값이 섞여 `O_CREAT`가 깨진 적이 있다.

### 5.3 프레임

요청 하나는 80바이트 헤더와 데이터 영역으로 이루어진다.

```
u32 magic("CCON")   u16 abi(=2)   u16 flags
u32 nr              u32 tid
i64 args[6]
i64 ret                       // 응답에서 커널이 채움
u32 in_len  u32 out_len       // 헤더 뒤에 붙는 바이트 길이
... in 바이트 ... out 바이트 ...
```

- Linux에서 포인터인 인자는 프레임 시작을 기준으로 한 바이트 오프셋이고, 0은 `NULL`이다. 데이터 영역 기준이면 `NULL`을 나타낼 수 없는데, `utimensat`이 `NULL`을 쓴다.
- 출력이 여러 개인 호출(`wait4`, `recvmsg`)은 출력 인자마다 자기 오프셋과 크기를 갖는다. 출력끼리 겹치면 `EFAULT`다.
- 데이터 영역은 최대 1 MiB다. 더 큰 읽기와 쓰기는 Linux처럼 짧은 결과를 돌려주고 호출자가 반복한다. 큰 요청을 자르는 일은 생성된 `sys.*` 래퍼가 한다. 전송 계층은 어느 인자가 길이인지 모르므로 넘치는 프레임에 `E2BIG`를 던진다.
- 커널은 헤더의 `tid`를 믿지 않는다. 채널 서버가 채널의 태스크 번호로 호출자를 정한다. 프로세스는 자기 pid를 속일 수 없다.

### 5.4 경계에서 한 번 해석한다

해석기는 `system-core`의 `abi` 모듈에 있는 순수 함수이고 표에서 생성된다. wasm 빌드와 대조 시험이 같은 함수를 쓴다. 해석에 실패하면 처리기를 부르지 않고 `EINVAL`이나 `EFAULT`를 돌려준다. 어떤 입력이 실패인지는 Linux가 정한다. `openat`은 알 수 없는 플래그 비트를 무시하므로 해석기도 지운다(`abi/types.rs`). 해석된 뒤 `system-core` 안에서는 타입을 믿고 다시 검사하지 않는다.

해석이 디스크립터 조회보다 먼저 일어나므로, 디스크립터와 포인터가 둘 다 잘못된 호출은 Linux의 `EBADF` 대신 `EFAULT`나 `EINVAL`을 돌려준다. 받아들인 차이다.

## 6. 커널

커널 코드는 `crates/system-core`의 `kernel` 기능 뒤에 있다(`abi/`, `file/`, `socket/`, `syscall/`, `task/`, `vfs/`, `kernel.rs`, `wait.rs`, `host.rs`). 같은 크레이트의 기능 밖 모듈(`fs/`, `io/`, `net/`, `process/`, `protocol/`)은 스위치가 꺼진 제품 경로의 `crates/system-wasm`이 쓰는 이전 구현이다(10.1절). 공개 진입점은 `Kernel::new`, `with_root`, `with_stores`, `submit`, `completions`, `tick`, `cancel`, `host_event`와 연결, 감시, 프로그램 설치용 메서드다. 재운 호출이 깨어날 때 프레임을 다시 해석해야 하므로 `submit`이 프레임을 소유하고, 결과는 `completions()`로 나온다.

### 6.1 프로세스와 태스크

- 프로세스는 pid, 부모, 프로세스 그룹, 세션, 현재 디렉터리, umask, 디스크립터 표, 시그널 상태, 자식 목록을 갖는다. 태스크는 프로세스 안의 실행 단위이고 채널 하나를 갖는다. Node의 워커 스레드는 같은 프로세스의 태스크다(8.7절).
- 생명주기는 Linux를 따른다. 종료하면 좀비가 되고 부모에게 `SIGCHLD`가 간다. 부모가 `wait4`로 거두면 사라진다. 부모가 먼저 죽으면 pid 1이 물려받는다.
- pid 1은 커널 안의 초기 태스크다. 워커가 없고 고아를 거둔다.
- 실행기가 사라진 프로세스(워커가 죽은 경우)는 `SIGKILL`로 죽은 것으로 처리한다.
- 현재 디렉터리는 경로가 아니라 inode 참조다. 디렉터리가 옮겨지거나 지워져도 Linux와 같이 동작한다.
- 스케줄링 호출은 값을 지키고 돌려줄 뿐 실행 순서를 바꾸지 않는다. 워커를 돌리는 것은 호스트의 스케줄러이기 때문이다. nice 값은 프로세스에, 정책과 우선순위와 CPU 친화성은 태스크에 둔다. 거절은 Linux와 같다. 사용자는 nice 값을 `RLIMIT_NICE`가 허락하는 데까지만 낮추고, 실시간 정책은 root만 쓰며, `SCHED_DEADLINE`은 요청한 시간의 합이 CPU의 95%를 넘으면 `EBUSY`이고(보장하지는 않는다), 없는 CPU만 고른 친화성은 `EINVAL`이다. `getcpu`는 친화성이 허락하는 첫 CPU를 답한다(`syscall/sched.rs`).
- 자원 한도(`prlimit64`)는 자기 것과 같은 사용자의 프로세스 것을 보고 바꾼다. 하드 한도를 올리는 것은 root뿐이다.

### 6.2 디스크립터

프로세스마다 디스크립터 표가 하나이고, 모든 종류(일반 파일, 디렉터리, 파이프 양 끝, PTY 마스터와 슬레이브, 소켓, epoll, eventfd, timerfd, signalfd, pidfd, inotify)가 열린 파일 하나로 들어온다. 가장 낮은 빈 번호를 재사용하고, `dup`과 상속은 같은 열린 파일(오프셋과 플래그)을 공유한다. `O_CLOEXEC`가 붙은 디스크립터는 `nuriteo_spawn`에서 닫힌다. `execve`와 같은 규칙이다.

timerfd는 만료 횟수를 읽는 타이머다. 타이머가 스스로 돌지는 않는다. 커널의 `tick`이 기한이 된 timerfd를 만료시켜 읽는 쪽을 깨우고, `read`와 `timerfd_gettime`은 그 순간까지 지난 만료를 먼저 센다(`file/timerfd.rs`). signalfd는 막아 둔 시그널을 `signalfd_siginfo` 레코드로 읽는다. 읽을 수 있는지는 묻는 태스크의 대기 중인 시그널에 달려 있는데 파일은 태스크를 보지 못한다. 그래서 커널이 호출을 실행할 때마다 그 태스크의 대기 시그널 집합을 모든 signalfd가 함께 보는 칸에 적는다(signalfd가 하나도 열려 있지 않으면 적지 않는다). 재운 호출은 그 태스크에 시그널이 오면 다시 실행되므로 `read`, `ppoll`, epoll이 따로 깨울 것 없이 본다. pidfd(`pidfd_open`)는 프로세스가 끝나면 읽을 수 있게 되고, `pidfd_send_signal`과 `waitid(P_PIDFD)`는 번호가 아니라 그 프로세스를 가리킨다(`file/signalfd.rs`).

확장 속성(`setxattr`, `getxattr`, `listxattr`, `removexattr`과 `l`, `f` 변형)은 inode에 붙은 이름과 값이다. `user.*`는 일반 파일과 디렉터리에만 두며 파일의 읽기·쓰기 권한을 따르고, sticky 디렉터리는 소유자만 바꾼다. `trusted.*`와 `security.*`는 root만 바꾸고, `trusted.*`는 사용자에게 보이지 않는다. 접근 제어 목록이 없으므로 `system.*`와 이름 공간이 없는 이름은 `EOPNOTSUPP`이다. 값은 저장소가 아니라 커널의 메모리에 inode가 사는 동안 둔다. 그래서 저장되는 파일 시스템의 속성도 커널이 다시 뜨면 사라진다(`syscall/xattr.rs`).

이름 있는 파이프(`mknodat`의 `S_IFIFO`)는 열려 있는 동안만 파이프 객체를 가진다. 읽는 쪽의 `open`은 쓰는 쪽을, 쓰는 쪽의 `open`은 읽는 쪽을 기다리는데, 서로 상대가 기다리는 것을 상대가 있는 것으로 쳐서 두 `open`이 함께 끝난다. `O_NONBLOCK`으로 읽기는 바로 열리고 쓰기는 읽는 쪽이 없으면 `ENXIO`이며, `O_RDWR`은 양 끝을 한 번에 연다. 쓰는 쪽이 아직 없을 때 `O_NONBLOCK`으로 연 읽는 쪽은 `poll`에 `POLLHUP`을 보이지 않는다: 있던 적 없는 쪽은 끊긴 것이 아니다. 그래서 `openat`은 기다릴 수 있는 호출이다. 열린 FIFO의 `fstat`은 파일 시스템의 inode가 아니라 파이프의 것을 보고한다. `mknodat`은 일반 파일, FIFO, 소켓 노드를 만들고 문자 장치는 root만 만든다.

`memfd_create`는 어디에도 붙지 않은 tmpfs에 이름 없는 파일을 만들어 연다. System V 공유 메모리도 거기 있다. 이름은 `/proc/<pid>/fd`의 링크가 `/memfd:이름 (deleted)`로 보인다. `MFD_ALLOW_SEALING`이나 `MFD_NOEXEC_SEAL`로 만든 파일은 `fcntl`의 `F_ADD_SEALS`로 봉인한다. `F_SEAL_SHRINK`와 `F_SEAL_GROW`는 크기를 줄이거나 늘리는 `ftruncate`, `fallocate`, 끝을 넘는 쓰기를, `F_SEAL_WRITE`와 `F_SEAL_FUTURE_WRITE`는 쓰기와 쓰기 가능한 공유 매핑을, `F_SEAL_EXEC`는 실행 비트를 바꾸는 `fchmod`를 `EPERM`으로 막고, `F_SEAL_SEAL`은 봉인을 더 못 하게 한다. 그렇게 만들지 않은 파일은 처음부터 `F_SEAL_SEAL`이다. 쓰기 가능한 공유 매핑이 어느 프로세스에든 있으면 `F_SEAL_WRITE`는 `EBUSY`다. 실행할 수 있는 파일의 `F_SEAL_EXEC`는 쓰기와 크기의 봉인을 함께 건다.

종류를 트레이트 객체가 아니라 열거형으로 둔다. 종류가 커널 안의 닫힌 집합이고, `read`, `write`, `poll`, `ioctl`, `close`가 그 열거형에 대한 한 번의 분기가 되기 때문이다.

### 6.3 파일 시스템

경로 해석은 한 함수가 맡는다. `dirfd`, 현재 디렉터리, `..`, 심볼릭 링크 한도(40회, 넘으면 `ELOOP`), 마운트 경계를 그 함수가 처리한다. 권한 비트, 스티키 비트, 시간, 하드 링크, `rename`의 원자성, `O_TMPFILE`과 `linkat`이 Linux의 의미대로 동작한다.

| 마운트 | 내용 | 저장 |
|---|---|---|
| `/` | 프로젝트, `node_modules`, 홈 디렉터리, `/usr`, `/etc`, `/bin` | 영속 저장소(6.4절) |
| `/tmp` | 임시 파일. 모드 1777 | 메모리. 부팅마다 빈다 |
| `/dev` | `null`, `zero`, `full`, `random`, `urandom`, `tty`, `console`, `ptmx`, `pts/`(그 안의 `ptmx`는 컨테이너의 `/dev/ptmx`가 가리키는 것), `shm/`(모드 1777), 심볼릭 링크 `fd`, `stdin`, `stdout`, `stderr` | 메모리(devtmpfs) |
| `/proc` | `cpuinfo`, `loadavg`, `meminfo`, `stat`, `uptime`, `version`, `mounts`, `filesystems`, `unsupported`, `self`, `thread-self`, `net/dev`, `sys/` 아래의 값들, 그리고 pid마다 `cmdline`, `comm`, `auxv`, `cwd`, `environ`, `exe`, `fd`, `maps`, `mounts`, `stat`, `statm`, `status` | 합성 |
| `/sys` | 디렉터리 `fs/cgroup`(그 위에 `cgroup2`), `devices/system/cpu/`의 `online`, `possible`, `present`, `block/loopN`과 그것을 가리키는 `dev/block/7:N` | 합성(sysfs) |

`/proc/unsupported`는 Linux에 없는 이 커널의 파일이다. 프로그램이 청했으나 커널에 없는 것을 프로세스별로 센다(`task/unsupported.rs`). 없는 시스템 콜(`ENOSYS`), 모르는 `ioctl` 요청, 모르는 `fcntl` 명령, 모르는 `prctl` 옵션이 대상이다. 한 줄에 pid, 프로그램 이름, 종류, 번호, 시스템 콜 이름(없으면 `-`), 횟수, 마지막 호출의 인자 여섯 개가 온다. 프로세스가 끝나도 줄은 남고, 4096줄을 넘으면 넘친 횟수만 센다. riscv64 실행기가 스스로 거절한 호출은 `nuriteo_unsupported`로 알린다. ELF 테스트가 실패하면 하니스(`packages/process-runtime/test/harness.ts`의 `explain`)가 이 파일을 읽어 실패 메시지에 붙인다.

프로세스의 이름(`comm`)은 Linux처럼 `exec`가 부른 경로의 마지막 성분 15바이트다. 심볼릭 링크로 부르면 링크의 이름이고(`/bin/ps`가 busybox를 가리켜도 `ps`), `#!` 스크립트는 스크립트 파일의 이름이다. `/proc/<pid>/exe`는 실행 중인 파일 자체다. 프로세스가 그 inode를 끝날 때까지 쥐고 있으므로(`Process.exe`) 이름이 지워지거나 다른 파일의 것이 되어도, 다른 마운트 네임스페이스에서도 열거나 다시 실행하면 같은 파일이다. `readlink`는 지워진 이름 뒤에 ` (deleted)`를 붙인다. 실행기도 경로가 아니라 `nuriteo_program`으로 그 파일을 열어 읽는다. `cwd`, `root`, `fd/<n>`도 같은 방식의 링크이고, 들여다볼 권한이 없는 프로세스의 것은 `EACCES`다. `PR_SET_NAME`은 부른 스레드의 이름을 바꾸고 `PR_GET_NAME`은 그것을 읽는다. 이름이 프로그램의 메모리에 있어서 riscv64 실행기가 `nuriteo_set_comm`과 `nuriteo_get_comm`으로 넘긴다. 스레드는 자기를 만든 스레드의 이름으로 시작하고, fork한 자식은 fork한 스레드의 이름을 받는다. `/proc/<pid>/comm`, `stat`, `status`의 이름은 프로세스의 첫 스레드의 것이다. `comm` 파일에 쓰는 것은 없다.

시스템 전체의 값은 프로그램만 센다. 호스트가 직접 만들어 스스로 부리는 프로세스(이미지가 없다)는 클라이언트가 쉬는 동안에도 커널에 걸린 호출이 없어서 커널이 보기에는 늘 도는 것처럼 보인다. 그래서 다음 값에서는 뺀다.

- `/proc/stat`의 `cpu` 줄: 사용자 시간과 시스템 시간은 프로그램들이 쓴 것의 합이고(거둔 프로세스의 것도 남는다), 나머지가 idle이다. 어느 CPU가 돌렸는지는 모르므로 CPU마다 똑같이 나눈다. `procs_running`은 지금 도는 프로그램 스레드 수다. `/proc/uptime`의 idle도 같은 계산이다.
- load average(`/proc/loadavg`, `sysinfo`의 `loads`): 도는 프로그램 스레드 수를 1분, 5분, 15분으로 감쇠한 평균이다. Linux는 5초마다 세는데 커널에는 주기적으로 부르는 시계가 없다. 그래서 스레드의 상태가 바뀔 때와 값을 읽을 때, 지난 5초 구간들을 한꺼번에 접는다. 두 변화 사이에는 수가 같으므로 늦게 접어도 값은 같다. 다만 호출 없이 계산만 하는 스레드가 생기거나 끝난 시점은 다음 변화 때 반영된다.
- `/proc/loadavg`의 넷째 항목은 예외다. 걸린 호출이 없는 스레드 수와 전체 스레드 수이고, 호스트가 부리는 것도 센다.
- `/proc/meminfo`와 `sysinfo`의 남은 메모리: 전체에서 메모리 파일시스템의 파일과, 실행기들이 알린 상주 바이트의 합(`AnonPages`)을 뺀 값이다.

프로세스의 메모리 값(`stat`의 `vsize`와 `rss`, `statm`, `status`의 `Vm*`)은 실행기가 알린다. 주소 공간은 실행기의 것이어서, riscv64 실행기가 매핑이 64 KiB 넘게 달라질 때마다 `nuriteo_memory`로 매핑한 바이트와 그 가운데 예약만 한 것이 아닌 바이트를 알린다. 에뮬레이터는 페이지를 건드렸는지 세지 않으므로 접근할 수 있게 매핑한 것을 모두 상주로 본다. Linux의 RSS보다 클 수 있다. 실행기가 알리지 않는 프로그램(riscv64가 아닌 것)은 명목값(64 MiB, 16 MiB)이다.

`/proc/<pid>/auxv`는 프로그램이 시작할 때 받은 보조 벡터다. 벡터는 실행기가 스택에 놓으므로, 실행기가 `nuriteo_auxv`로 그 사본을 커널에 알리고 커널이 프로세스마다 간직한다. `fork`한 자식은 부모의 것을 갖고, `execve`하면 새 이미지의 실행기가 알릴 때까지 비어 있다. 소유자만 읽는다(0400). riscv64가 아닌 프로그램은 보조 벡터가 없어 빈 파일이다.

`/proc/sys`에는 커널이 실제로 따르는 값만 있다(`vfs/procfs.rs`의 `FIXED`). 그 가운데 한도(`task/settings.rs`의 `Setting`)는 root가 바꿀 수 있고 바꾼 때부터 그대로 듣는다. 범위를 벗어난 값은 `EINVAL`이다. System V IPC와 메시지 큐의 한도는 IPC 네임스페이스마다 따로다. 나머지는 읽기만 된다. `kernel/`의 `hostname`, `domainname`, `ostype`, `osrelease`, `version`, `ngroups_max`(32), `cap_last_cap`, `pid_max`, `tainted`, System V IPC의 한도(`sem`, `shmmax`, `shmall`, `shmmni`, `msgmax`, `msgmnb`, `msgmni`), 열 때마다 새 값을 주는 `random/uuid`, `fs/`의 `nr_open`, `pipe-max-size`, `mount-max`, `net/core/somaxconn`, `net/ipv4/ip_local_port_range`다. `/proc/net/dev`는 두 인터페이스를 보이되 커널이 세지 않는 계수는 0이다. `/proc/filesystems`는 커널이 가진 파일 시스템 종류다. `/proc/cpuinfo`는 읽는 프로그램의 기계에 따라 다르다. riscv64 프로그램(ELF)에는 riscv64 Linux의 형식으로 에뮬레이터의 hart를 보인다(`processor`, `hart`, `isa`는 `rv64imafdc`, `mmu`는 `sv39`). 그 밖의 프로그램에는 커널이 도는 기계(WebAssembly)를 보인다. `/proc/<pid>/maps`와 `mem`은 주소 공간을 가진 실행기가 답한다(6.15절). 매핑된 범위가 줄마다 있고 힙은 `[heap]`, 주 스레드의 스택은 `[stack]`, 파일 매핑은 파일의 이름과 오프셋이 붙는다. 이 기계에는 페이지 보호가 없어서 파일이 아닌 범위는 `rwxp`, 예약만 된 범위는 `---p`다. riscv64가 아닌 프로그램의 `maps`는 Linux의 커널 스레드처럼 빈 파일로 읽힌다. `auxv`는 없다.

부팅이 씨앗(seed)으로 만드는 것은 `/etc`의 `passwd`, `group`, `hosts`, `hostname`, `resolv.conf`, `os-release`, `/usr/share/zoneinfo/UTC`를 가리키는 `/etc/localtime`, 그리고 `/bin`, `/usr/bin`, `/root`, `/home/user`, `/workspace`(uid 1000 소유)다(`crates/system-core/src/vfs/seed.rs`). 프로그램은 호스트가 `Kernel::install_program`으로 `/bin`과 `/usr/bin`에 둔다. 그 이름에 이미 무언가 있으면 그대로 둔다. root가 놓은 배포판의 파일이나 링크가 내장 프로그램과 이름이 같으면 디스크에 있는 것, 곧 배포판의 것이 돈다.

`mount`는 `CAP_SYS_ADMIN`이 있는 프로세스가 디렉터리에 새 tmpfs(`tmpfs`, `ramfs`)를 붙인다(`syscall/mount.rs`). 옵션의 `mode`, `uid`, `gid`가 루트 디렉터리에 적용되고 `size`, `nr_blocks`, `nr_inodes`가 한도다(6.3절). 덮인 디렉터리의 내용은 가려졌다가 `umount2`로 떼면 돌아온다. `umount2`는 그 안의 파일이 열려 있거나 프로세스의 디렉터리가 그 안에 있으면 `EBUSY`이고, `MNT_DETACH`는 이름에서만 떼어 열린 파일은 닫을 때까지 쓰게 둔다(이때 그 파일 시스템의 메모리는 돌려받지 않는다). 부팅 때 붙은 것(`/tmp`, `/dev`, `/proc`, `/sys`, `/sys/fs/cgroup`)은 부팅 때의 마운트 네임스페이스에서 뗄 수 없다(`EBUSY`). 모르는 종류는 `ENODEV`다.

`/proc`과 `/sys`도 마운트마다 따로인 파일 시스템이다(`vfs/mounts.rs`). 그 노드의 이름에는 inode처럼 어느 마운트로 왔는지가 들어 있다(`Vnode::Proc(마운트, 노드)`). 그래서 그 안의 디렉터리와 파일을 bind할 수 있고, 그 위에 다른 것을 붙일 수 있으며(`/proc/sys`를 읽기 전용으로 bind하기, 파일을 `/dev/null`로 가리기), 플래그가 자리마다 따로고, `--rbind`에 딸려 온다. `mount -t proc`은 붙일 때마다 새 파일 시스템이고 부른 프로세스의 PID 네임스페이스를 보인다. `hidepid`(0, 1, 2, 4), `gid`, `subset=pid`를 지킨다. `sysfs`와 `cgroup2`는 커널에 하나이며 여러 자리에 붙는다. `devtmpfs`는 `/dev`의 bind 마운트이고, `devpts`는 `/dev/pts` 디렉터리의 bind 마운트다(Linux의 `devpts`는 붙일 때마다 새 것이지만 여기서는 pty가 하나의 목록이다). `mqueue`는 부른 쪽의 IPC 네임스페이스에 있는 POSIX 메시지 큐의 디렉터리다. 파일을 만들면 큐가 생기고 지우면 없어지며, 읽으면 `QSIZE:` 줄이 나온다. 네임스페이스가 끝나도 붙어 있는 동안은 보이고 새로 만들기만 `EACCES`다. 새로 만들며 연 것이 아니면 그 디스크립터로 `mq_send`를 부르지는 못한다. 이미 그 파일 시스템이 붙은 자리에 같은 것을 또 붙이면 `EBUSY`이고, `/proc/<pid>/fd`의 항목 위에는 붙일 수 없다(`ENOENT`). 프로세스가 끝나면 그 `/proc/<pid>` 아래에 붙은 것도 떨어진다. 사용자 네임스페이스의 root는 지금 가려진 데가 없는 `/proc`이나 `/sys`가 보일 때만 새것을 붙인다(`EPERM`). `/proc/<pid>/mounts`와 `mountinfo`는 그 프로세스의 네임스페이스에서 그 프로세스의 루트 아래에 있는 마운트를 그 루트 기준 경로로 보여준다.

마운트 전파는 Linux의 `sharedsubtree` 규칙을 따른다. `MS_SHARED`로 만든 마운트는 피어 그룹에 들고, 그것을 bind하거나 네임스페이스와 함께 복사한 마운트도 같은 그룹이다. 그룹의 한 마운트 안에서 붙이거나 떼면 나머지의 같은 자리에도 붙고 떨어진다. `MS_SLAVE`로 만든 마운트는 받기만 하고 주지 않으며, 다시 `MS_SHARED`로 만들면 받은 것을 자기 그룹에 넘긴다. `MS_UNBINDABLE`은 bind되지 않고(`EINVAL`) `MS_REC` 복사에서 빠진다. 공유 마운트 안에 붙는 것은 공유가 된다. 떼려는 자리 가운데 하나라도 쓰는 중이면 모두 그대로 두고 `EBUSY`이고, 안에 다른 것이 붙어 있는 짝만은 남는다. 공유 마운트 안의 마운트는 옮길 수 없다(`EINVAL`). `mountinfo`는 `shared:N`, `master:N`, `propagate_from:N`, `unbindable`을 보인다. 부팅 때 붙은 것은 모두 private이다.

마운트 네임스페이스는 마운트 트리의 복사본이다. `unshare(CLONE_NEWNS)`는 호출한 프로세스의 네임스페이스에 있는 마운트마다 같은 저장소를 쓰는 새 마운트를 만들어 같은 자리에 붙이고(`Vfs::copy_namespace`), 프로세스의 루트와 작업 디렉터리를 복사본의 같은 디렉터리로 옮긴다. inode의 이름에 마운트 번호가 들어 있으므로 그 뒤의 `mount`와 `umount2`는 그 네임스페이스의 마운트에만 닿고, 파일 내용은 양쪽이 같다. 복사본은 `mount`가 붙인 것으로 치므로 그 안에서는 `/proc`이나 `/tmp`도 뗄 수 있다. 새 네임스페이스의 주인이 다른 사용자 네임스페이스이면 복사해 온 마운트는 잠긴다: 떼거나 옮기면 `EINVAL`이고, 걸려 있던 플래그를 풀면 `EPERM`이다. 공유 마운트의 복사본은 이때 피어가 아니라 슬레이브가 되어, 안에서 붙인 것이 밖에 보이지 않는다. 네임스페이스는 프로세스의 것이고(`Process.mnt`, 루트와 작업 디렉터리가 프로세스의 것이므로) 스레드가 여럿인 프로세스의 `unshare(CLONE_NEWNS)`는 `EINVAL`이다. 자식은 부모의 네임스페이스에 있고, `setns`는 `/proc/<pid>/ns/mnt` 파일이나 pidfd로 들어가 루트와 작업 디렉터리를 그 네임스페이스의 루트로 바꾼다(`CAP_SYS_ADMIN`과 `CAP_SYS_CHROOT`). 안에 프로세스가 없고 열린 파일도 없는 네임스페이스의 마운트는 다음 시스템 콜 때 떼어진다(`Vfs::end_namespace`).

`pivot_root(new_root, put_old)`는 호출한 프로세스의 마운트 네임스페이스에서 `new_root`에 붙은 마운트를 루트로 만들고 그때까지의 루트 마운트를 `put_old`에 붙인다. 그 네임스페이스의 프로세스 가운데 루트나 작업 디렉터리가 옛 루트였던 것은 새 루트로 바뀐다. 컨테이너를 준비하는 순서(`unshare -m`, `mount --bind`, `pivot_root`, `umount -l`)가 이렇게 돈다. `new_root`가 마운트의 루트가 아니거나 `put_old`가 그 아래가 아니면 `EINVAL`, `new_root`가 지금 루트와 같은 마운트이면 `EBUSY`다. Linux와 달리 부팅 때부터 있는 네임스페이스에서는 `EINVAL`이다(커널이 자기 파일을 그 루트에서 찾는다). `new_root`와 `put_old`가 같은 디렉터리이면(`pivot_root(".", ".")`) 옛 루트가 새 루트 위에 쌓이고, `umount2(".", MNT_DETACH)`로 뗀다. 한 디렉터리에 쌓인 마운트는 맨 위의 것이 보인다.

bind 마운트(`MS_BIND`)는 파일 시스템의 디렉터리를 다른 디렉터리에 한 번 더 붙인다. 새 마운트는 자기 번호를 갖되 저장소는 원래 마운트의 것을 쓴다(`Vfs::bound`, `Mount.shares`). inode의 이름이 `(마운트, 번호)`이므로 같은 파일이 마운트마다 다른 이름을 갖고, 그 덕에 bind의 루트에서 `..`가 붙은 자리의 부모로 가고 `getcwd`가 걸어온 경로를 내며 읽기 전용 같은 플래그가 마운트마다 따로다(`mount -o remount,bind,ro`). `st_dev`와 `st_ino`는 양쪽이 같다. 두 마운트 사이의 `rename`과 `link`는 Linux처럼 `EXDEV`다. 파일에 딸린 커널 상태(잠금, 이름 있는 파이프, 확장 속성, seal, inotify와 fanotify 표시, Unix 소켓 이름, Landlock 규칙, 공유 메모리)는 저장소를 가진 마운트의 이름으로 맞춰(`Vfs::canon`) 어느 쪽으로 열어도 하나다. `MS_REC`는 그 아래 붙은 파일 시스템도 같은 자리에 함께 붙이고, `MS_MOVE`는 `mount`로 붙인 마운트를 다른 디렉터리로 옮긴다. 원래 마운트를 `umount2`로 떼어도 bind 마운트는 남고, 파일은 그 파일 시스템의 마지막 마운트가 떨어지고 열린 파일이 없을 때 돌려받는다(`Vfs::reclaim`). 루트가 어느 디렉터리에도 붙어 있지 않은 마운트(네임스페이스의 루트, 아직 붙이지 않은 트리, 쓰는 중에 떼어 낸 마운트)의 루트에서 `..`는 자기 자신이다. `MNT_DETACH`는 그 안에 붙은 마운트도 함께 뗀다. 파일은 디렉터리가 아닌 것 위에 붙일 수 있고, 디렉터리와 섞으면 `ENOTDIR`이다.

디스크립터로 다루는 마운트 호출(`syscall/fsmount.rs`)도 있다. util-linux의 `mount`는 이 호출이 있으면 이것을 쓴다.

- `fsopen`은 만들 파일 시스템의 디스크립터를 열고, `fsconfig`가 옵션을 하나씩 정한 뒤 `FSCONFIG_CMD_CREATE`로 만든다. 모르는 옵션은 정할 때 `EINVAL`이고, 이유는 그 디스크립터를 읽으면 나온다(없으면 `ENODATA`). `fspick`은 붙어 있는 파일 시스템의 디스크립터를 열고 `FSCONFIG_CMD_RECONFIGURE`가 옵션을 바꾼다.
- `fsmount`와 `open_tree(OPEN_TREE_CLONE)`는 어디에도 붙지 않은 트리를 만든다. 트리는 네임스페이스처럼 번호를 갖지만(`Vfs::keep_apart`, 2^40부터) 어느 프로세스의 것도 아니다. 디스크립터로는 그 안의 파일에 닿고, `move_mount`가 붙이면 그 네임스페이스의 것이 된다. 붙이지 않은 채 디스크립터가 모두 닫히면 떼어진다.
- `move_mount`는 붙어 있는 마운트도 옮긴다. `MOVE_MOUNT_BENEATH`는 대상에 붙어 있는 마운트의 아래에 넣고, `MOVE_MOUNT_SET_GROUP`은 대상이 원본의 피어 그룹에 들게 한다.
- `mount_setattr`와 `open_tree_attr`는 마운트의 플래그와 전파를 바꾼다. `AT_RECURSIVE`이면 아래까지 모두 바꾸거나 하나도 바꾸지 않는다. id를 옮겨 보이는 마운트(`MOUNT_ATTR_IDMAP`)는 `EINVAL`이다. Linux가 그것을 모르는 파일 시스템에 주는 답과 같다.
- `listmount`는 한 마운트 아래의 마운트를, `statmount`는 마운트 하나의 정보를 다시 쓰이지 않는 id로 알린다. 그 id는 `statx`가 `STATX_MNT_ID_UNIQUE`로 주는 값이고, `mountinfo`의 번호에 2^31을 더한 것이다. 호출한 프로세스의 루트에서 닿지 않는 마운트는 `CAP_SYS_ADMIN`이 없으면 `EPERM`이다.

마운트는 플래그를 간직한다. `MS_RDONLY`, `MS_NOSUID`, `MS_NODEV`, `MS_NOEXEC`, `MS_NOSYMFOLLOW`와 접근 시각의 `MS_NOATIME`, `MS_NODIRATIME`, `MS_RELATIME`, `MS_STRICTATIME`이다. `mount`로 붙인 것은 요청한 플래그만 갖고(접근 시각은 따로 말하지 않으면 relatime), `MS_REMOUNT`가 붙어 있는 것의 플래그를 바꾼다(`/`와 부팅 때 붙은 것도 된다). `MS_BIND` 없는 `MS_REMOUNT`의 읽기 전용은 파일 시스템의 것이라 모든 자리에서 그렇다. `nosymfollow` 마운트의 심볼릭 링크는 읽을 수는 있고 따라가면 `ELOOP`다. 접근 시각은 메모리에 있는 파일 시스템만 플래그대로 고친다. `/`에서는 읽기가 저장이 되므로 고치지 않는다. `/proc/mounts`와 `statfs`의 `f_flags`가 그 값을 보인다. 읽기 전용 마운트에서는 파일과 디렉터리를 쓰려고 여는 것, 만들기, 지우기, 이름 바꾸기, 링크, 모드와 주인과 시각과 확장 속성 바꾸기, `access(W_OK)`가 root에게도 `EROFS`다. 장치, FIFO, 소켓은 쓰려고 열 수 있다. 쓴 것이 그 파일 시스템에 남지 않기 때문이다. 쓰려고 연 파일이 있는 파일 시스템은 읽기 전용으로 바뀌지 않는다(`EBUSY`). `nosuid` 마운트의 프로그램은 set-user-ID 비트로 id를 얻지 못하고, `noexec` 마운트의 프로그램은 실행되지 않는다(`EACCES`). `nodev` 마운트의 장치 노드는 열리지 않는다(`EACCES`). `/tmp`가 그렇다.

파일 감시는 inotify 디스크립터다. 커널이 모든 쓰기를 보므로 편집기가 고친 파일을 개발 서버가 안다. Vite의 HMR과 Node의 `fs.watch`가 여기에 의존한다. 보던 파일 시스템이 언마운트되면 `IN_UNMOUNT`와 `IN_IGNORED`가 온다. 커널은 호스트의 감시 구독(`Kernel::watch`)도 받아 페이지 쪽 편집기 동기화에 쓴다.

**구멍과 큰 파일.** 파일은 쓴 블록(4096바이트)만 차지한다. 쓰지 않은 자리는 0으로 읽히는 구멍이고, `SEEK_DATA`와 `SEEK_HOLE`이 그 경계를 알리며 `st_blocks`는 저장한 블록만 센다.

- 한 파일은 2^53에서 4096바이트를 뺀 크기까지다. 그보다 길게 만들면 `EFBIG`, 그 너머로 `lseek`하면 `EINVAL`이다. Linux의 tmpfs는 2^63-1까지지만 호스트의 수가 배정밀도라 그 위의 크기와 오프셋을 정확히 말하지 못한다. 오프셋이 있는 모든 호출(`read`, `pwrite`, `mmap`, `ftruncate`, `sendfile`, `copy_file_range`, `splice`)이 4 GiB 너머에서도 같다. `RLIMIT_FSIZE`도 그렇다.
- 메모리에 있는 파일 시스템(`MemStore`)은 내용을 256 KiB 조각으로 나누고, 조각마다 처음 저장한 페이지부터 마지막 페이지까지만 갖는다. 저장소가 차지하는 것에는 한도가 있고 넘으면 `ENOSPC`다(아래).
- `/`의 저장소(`Store`)는 전부터 내용을 익스텐트로 적었으므로 형식이 바뀌지 않았다. 구멍은 익스텐트가 없는 자리이고, 이미 있는 파일은 그대로 읽힌다. `st_blocks`는 한 바이트라도 저장한 블록의 수다.
- ext 이미지는 구멍을 알리고 `st_blocks`는 이미지에서 차지하는 블록이다. squashfs는 구멍을 알리지 않는다. 파일 전체가 데이터이고 `st_blocks`는 크기에서 온다.
- 루프 장치의 이미지는 통째로 메모리에 읽으므로 1 GiB까지만 마운트된다(`EFBIG`). 아래의 몫에 자리가 없으면 `ENOMEM`이다.

**메모리의 한도.** 커널의 메모리는 wasm32라 모두 합해 4 GiB이고, 할당이 실패하면 커널이 죽는다. 그래서 프로그램이 채울 수 있는 것에 세 겹의 한도가 있다.

- **파일 시스템마다.** tmpfs는 기본으로 기계 메모리의 절반과 그 페이지 수만큼의 inode를 갖는다. Linux와 같다. `size=`(`k`, `m`, `g`, `%`), `nr_blocks=`, `nr_inodes=`가 이를 바꾸고 0은 한도가 없다는 뜻이다. `mount -o remount`는 지금 쓰는 것보다 작게 만들거나 한도가 없던 것에 한도를 주지 못한다(`EINVAL`). 쓰기는 들어가는 데까지 쓰고 그다음이 `ENOSPC`다. 하드 링크와 확장 속성은 inode의 자리를, 긴 심볼릭 링크는 블록 하나를 차지한다. `statfs`가 이 값을 알리고 `/proc/mounts`에 기본값이 아닌 것이 보인다. `ramfs`에는 이 한도가 없다.
- **모두 합해.** 메모리에 있는 모든 파일(`/tmp`, `/dev/shm`, 메모리의 `/`, 붙인 tmpfs, `memfd_create`, System V 공유 메모리, 마운트한 이미지)은 커널 메모리의 4분의 3인 3 GiB를 나눠 쓴다(`system_storage::Pool`). 파일의 크기가 아니라 힙에서 실제로 차지하는 바이트를 센다. 영속 `/`는 inode와 익스텐트의 표가 여기에 든다. 한도가 없는 파일 시스템도 이것을 넘지 못한다.
- **나머지.** 파이프, 소켓, 큐, 잠금, 디스크립터는 종류마다 한도가 있지만 root에게는 없는 것이 많다. 커널은 부팅할 때 64 MiB를 따로 떼어 둔다(`crates/kernel-wasm/src/heap.rs`). 할당이 실패하면 그것을 풀어 하던 호출을 끝내고, 그것을 다시 떼지 못하거나 남은 메모리가 256 MiB보다 적은 동안은 커널이 기억할 것을 늘리는 호출이 `ENOMEM`이다(`syscall/low.rs`). 닫기, 지우기, 읽기, 기다리기, 끝내기는 그대로 되므로 자리를 다시 낼 수 있다.

tmpfs의 할당량(`usrquota`)은 없다. 설정 `CONFIG_TMPFS_QUOTA`가 없는 Linux처럼 그 옵션은 `EINVAL`이고 파일 시스템에서 `EDQUOT`가 나오지 않는다.

파일 잠금은 두 가지이고 서로를 보지 않는다. `fcntl`의 레코드 잠금은 프로세스가 가진 바이트 범위이고, `flock`은 열린 파일 기술(open file description)이 가진 파일 전체의 잠금이다. `dup`과 `fork`로 생긴 디스크립터는 `flock` 잠금을 함께 갖고, 마지막 디스크립터가 닫힐 때 풀린다(`vfs/locks.rs`). `F_OFD_SETLK` 계열은 레코드 잠금과 같은 바이트 범위 잠금인데 주인이 열린 파일 기술이다. 같은 프로세스의 다른 기술이나 그 프로세스의 레코드 잠금과도 부딪히고, 기술의 마지막 디스크립터가 닫힐 때 풀리며, `F_GETLK`은 그런 잠금의 `l_pid`를 -1로 알린다. 교착 검사는 프로세스가 주인인 잠금끼리만 한다.

`fallocate`는 메모리에 있는 파일이면 자리를 잡는다. 잡은 자리는 `st_blocks`에 들고, Linux의 tmpfs처럼 쓰기 전까지는 `SEEK_HOLE`에 구멍으로 보인다. `/`에서는 자리를 잡지 않는다. 저장소는 덮어쓰는 내용도 새 자리에 쓰므로 미리 잡아 둘 자리가 없다. 그래서 `fallocate`가 성공한 뒤의 쓰기도 `ENOSPC`가 될 수 있다. `FALLOC_FL_PUNCH_HOLE`은 온전히 들어가는 블록을 버리고 양 끝은 0으로 쓴다. `FALLOC_FL_ZERO_RANGE`는 구멍을 내고 자리를 잡는다. Linux의 tmpfs에는 없고 ext4에는 있는 모드다. 뒤의 바이트를 옮기는 `FALLOC_FL_COLLAPSE_RANGE`와 `FALLOC_FL_INSERT_RANGE`는 tmpfs처럼 `EOPNOTSUPP`이다.

`sendfile`, `copy_file_range`, `splice`는 커널 호출이 아니라 ELF 실행기가 읽기와 쓰기로 옮긴다(`elf/host.ts`). 위치가 있는 쪽은 쓴 만큼만 위치를 옮기므로 오류나 가득 찬 목적지에서 잃는 바이트가 없다. 파이프에서 꺼내는 `splice`는 커널이 한다(`nuriteo_splice`). 파이프는 되감을 수 없으므로 목적지가 받은 만큼만 파이프에서 빠져야 하기 때문이다. 파이프로 넣을 때는 들어갈 자리를 먼저 묻는다(`nuriteo_pipe_room`). 조금 읽은 페이지도 한 자리를 차지하므로 자리는 크기에서 든 바이트를 뺀 것보다 작다.

같은 식으로 실행기가 커널에 있는 호출로 만드는 것이 더 있다. `preadv2`와 `pwritev2`는 오프셋이 -1이면 파일 위치에서, 아니면 그 오프셋에서 읽고 쓴다. 장치를 기다리는 일이 없으므로 `RWF_DSYNC`, `RWF_SYNC`, `RWF_HIPRI`는 받기만 하고, `RWF_NOWAIT`와 `RWF_APPEND`는 `EOPNOTSUPP`이다. `sendmmsg`와 `recvmmsg`는 메시지마다 `sendmsg`와 `recvmsg`를 부르고, 하나라도 오간 뒤의 오류는 오간 수로 끝난다. `execveat`은 디렉터리 아래의 경로를 실행하고, `AT_EMPTY_PATH`(`fexecve`)는 `/proc/self/fd/N`으로 연 파일 자체를 실행한다. 메모리는 디스크로 내려가지 않으므로 `mlock2`, `mlockall`, `munlockall`은 인자만 검사하고, `mincore`는 0만 든 이름 없는 페이지를 건드리지 않은 것으로 보고 없다고 답하고, 나머지는 있다고 답한다. 이 호출들은 WALI 프로그램에는 없다.

### 6.4 영속 저장소

커널이 마운트하는 파일 시스템은 `system_storage::FileStore` 트레이트 하나다(`crates/system-storage/src/fs.rs`). `/`는 `Store`이고 `/tmp`와 `/dev`는 `MemStore`다. 경로 해석, 권한 검사, `st_dev` 계산, inotify 전달은 커널에 남는다. 저장한 블록의 수, 구멍의 자리, 구멍 내기는 백엔드가 안다(`stored`, `seek`, `punch`, `reserve`). 시스템 콜은 백엔드를 묻지 않는다.

**배치는 로그 구조다.** 파일 내용은 큰 팩 파일 몇 개에 이어 쓰고, inode 표와 디렉터리는 메모리에 두며 변경을 저널에 기록한다. `npm install`은 작은 파일 수만 개를 쓰는데, 이를 OPFS 파일 수만 개가 아니라 순차 쓰기로 바꾸기 위해서다. P2 실험(Chrome 158, 실제 패키지 저장소의 크기 분포로 파일 2만 개, 355 MB)에서 팩에 이어 쓰기는 0.19초, 파일마다 OPFS 파일을 두는 방식은 6.3~9.7초였다. 전부 읽기는 0.05초와 4.3~8.2초였다. 파일마다 두는 방식은 파일당 핸들 열기 0.3~0.5 ms가 한계였다.

**백엔드는 동기다.** 커널 워커가 OPFS 동기 접근 핸들(`createSyncAccessHandle`)로 직접 읽고 쓴다(`packages/browser-host/src/storage-opfs/slot-device.ts`). 팩 읽기는 미리 읽기 캐시(합계 4 MiB, 첫 창 32 KiB에서 두 배씩 1 MiB까지)를 거친다(`crates/system-storage/src/cache.rs`).

**규칙.**

- **커밋 시점.** `fsync`, `fdatasync`, `syncfs`, `sync`, 프로세스 종료(부모가 종료를 알기 전), 첫 미커밋 변경 뒤 1초(`COMMIT_INTERVAL`)의 타이머, 페이지의 `pagehide`(`KernelWorkerClient.syncOnPageHide`), 커널 워커의 `stop`이 커밋한다. 커밋 사이에 탭이 죽으면 그 구간의 변경을 잃는다. 백그라운드 커밋이 실패하면 변경은 남고 다음 간격에 다시 시도한다.
- **복구는 저널을 믿는다.** 워커 종료, 렌더러 충돌, 브라우저 강제 종료 시험에서 `flush`하지 않은 팩 바이트도 남아 있었지만 저널에는 `flush`한 항목만 있었다(P2). 저널의 마지막 항목 뒤의 팩 바이트는 버린다. 저널 항목은 순서대로 적용하면 같은 상태가 되도록 만들고, `rename`은 항목 하나다.
- **유지 보수.** 타이머가 커밋한 뒤 `FileStore::maintain`이 한 단계만 한다. 저널이 16 MiB를 넘으면 체크포인트를 쓰고, 아니면 죽은 바이트가 16 MiB를 넘을 때 죽은 비율이 50% 이상인 팩 하나를 압축한다. 할 일이 남으면 20 ms 뒤에 다음 단계를 한다. 커널 wasm의 팩 상한은 16 MiB(`crates/kernel-wasm/src/lib.rs`)이므로 한 단계가 옮기는 양은 8 MiB 이하다. 커널 워커 하나가 모든 호출을 처리하므로 큰 입출력은 이렇게 나눠야 다른 프로세스가 멈추지 않는다.
- **탭 하나가 프로젝트 하나를 연다.** OPFS 동기 접근 핸들은 배타 잠금이고, 첫 탭이 잡고 있으면 두 번째 탭은 어떤 모드로도 열지 못했다(P2). 커널 워커는 부팅 전에 Web Lock `vk-storage:<project>`를 `ifAvailable`로 잡는다. 다른 탭은 `held-elsewhere`를 받는다. 새로고침 직후에는 이전 페이지의 워커가 잠금을 쥐고 있을 수 있으므로 `KernelWorkbench`가 200 ms마다 최대 3초 다시 시도한다.
- **inode 번호.** `st_ino`는 저장소의 inode 번호라 재부팅 뒤에도 같다. 열린 파일과 현재 디렉터리는 저장소가 `retain`과 `release`로 센다. 지운 뒤에도 열린 inode는 마지막으로 닫힐 때 해제된다.

**무엇이 남는가.** `/` 전체가 저장소 하나다. `/home/user`, `/workspace`, `/usr`, `/etc`, `/bin`이 모두 남는다. 따로 나누면 그 사이의 `rename`이 `EXDEV`가 되어 npm처럼 옮기는 도구가 복사로 바뀌기 때문이다. `/tmp`, `/dev`, `/proc`, `/sys`는 남기지 않는다. 마운트 지점 디렉터리는 `/`에 남고 그 위의 마운트는 매번 새로 만든다.

**두 번째 부팅.** 씨앗은 없는 항목만 만든다. 사용자가 고친 `/etc/hosts`는 덮지 않는다. 씨앗 자리에 다른 종류의 파일이 있으면 부팅이 실패한다. 형식 판이 다르면 부팅이 실패하고 자동 이전은 하지 않는다. 커널 wasm의 `kernel_boot`는 상태 코드를 돌려주고, JS는 이를 `KernelBootError`(`held-elsewhere`, `corrupt`, `version`, `device`, `seed`)로 바꾼다(`packages/browser-host/src/kernel/kernel-module.ts`).

**스냅샷.** 실행 중인 프로세스는 JS 힙을 저장할 수 없으므로 스냅샷 대상이 아니다. 파일 시스템의 영속 형식이 곧 저널과 팩이다. `Store`에는 이름 붙은 스냅샷이 있지만(`snapshot`, `clone_snapshot`) 커널은 아직 내보내지 않는다.

`crates/system-storage-wasm`은 저장소 형식을 커널 없이 시험하고 재는 모듈이다.

### 6.5 대기와 깨움

처리기는 끝까지 실행되어 `SysOutcome`을 돌려준다. `Done`은 결과를 담고, `Blocked`는 호출을 재웠다는 뜻이며, `Exited`는 호출자가 끝났다는 뜻이다(`crates/system-core/src/wait.rs`).

- **커널은 멈추지 않는다. 멈추는 것은 호출자다.** 프로세스 워커는 응답이 올 때까지 기다린다(7.2절).
- **깨우면 처음부터 다시 실행한다.** 재운 호출은 (태스크, 슬롯)별로 프레임과 함께 보관된다. 대기 키(`Readable`, `Writable`, `ChildOf`, `Signal`, `Futex`, `Lock`, `Ipc`)가 울리거나 기한이 지나면 같은 호출을 다시 실행한다.
- **부분 진행은 `Resume`에 남긴다.** 처음부터 다시 실행하는 것만으로는 틀리는 호출이 있다. 64 KiB 파이프에 1 MiB를 쓰는 `write`는 Linux에서 일부를 쓰고 계속 기다렸다가 전체 길이를 돌려준다. 처리기는 옮긴 만큼을 확정하고 `Resume::Written { done }`으로 재운다. 바깥으로의 `connect`는 호스트 요청을 한 번만 보내야 하므로 `Resume::Connecting`으로 표시한다.
- **기한은 첫 실행에서 정한다.** `epoll_pwait`, `ppoll`, `nanosleep`, `futex`의 상대 시간 제한은 첫 실행 때 절대 시각으로 바꾼다. 다시 실행할 때 새로 계산하지 않는다.
- **준비 상태는 밑의 객체에 속한다.** 대기 키의 `FileId`는 열린 파일이 아니라 파이프, eventfd, epoll 같은 객체를 가리킨다. 재운 `read` 중에 디스크립터가 닫혀도 Linux처럼 그 파일은 호출이 끝날 때까지 유지된다.
- **깨움을 잃지 않는다.** 커널이 단일 스레드이므로 준비 상태 확인과 대기열 등록 사이에 다른 처리기가 끼어들지 않는다.
- **`epoll`의 보고 순서는 Linux의 준비 목록 순서를 따른다.** 프로그램이 그 순서를 본다.
- **`EPOLLEXCLUSIVE`는 하나만 깨운다.** 같은 파일을 이렇게 보는 epoll이 여럿이면 누가 기다리고 있는 것 가운데 먼저 넣은 하나만 깨우고, 그냥 보는 epoll과 `poll`은 모두 깨운다(`wait.rs`의 `fire`). Linux와 다른 점은 하나다. 깨우지 않은 epoll도 나중에 `epoll_wait`을 부르거나 시한이 다하면 아직 남은 것을 알린다. Linux는 그때도 알리지 않는다.
- **시간 제한이 없는 대기를 끊는 수단은 시그널과 프로세스 종료다.** 전송 계층에는 시간 제한이 없다.

### 6.6 소켓

- **커널 안의 연결.** `AF_UNIX`, 그리고 루프백(`127.0.0.0/8`, `::1`)의 `AF_INET`과 `AF_INET6`을 커널 안에서 처리한다. 스트림과 데이터그램(UDP)이 있다. 게스트는 루프백, 와일드카드, Unix 주소에만 묶을 수 있다. 버퍼 크기와 `SO_RCVBUF`의 두 배 규칙은 Linux 기본값(212992)을 따른다.
- **커널 밖으로의 연결.** 루프백이 아닌 주소로의 `connect`는 `Host::net_connect`로 가고, 커널 호스트의 중계가 받는다(9.1절). 중계가 없으면 `ENETUNREACH`다. 바깥 주소로 보낸 데이터그램은 `Host::net_datagram`으로 나가고 답은 `Kernel::net_datagram`으로 들어온다. 네트워크 게이트웨이가 있을 때만 길이 있다([네트워크 설계](network.md)). 바이트는 당겨 가는 방식이다. 게스트가 보낸 바이트가 빈 중계 버퍼에 들어오면 커널이 `net_send_ready`를 부르고 호스트가 `Kernel::net_take`로 가져간다. 중계 버퍼(`RELAY_BUFFER`, 256 KiB)가 차면 게스트의 쓰기가 기다린다. 받은 바이트는 `Kernel::net_give`로 넣는다. 커널은 게스트의 수신 버퍼에 들어가는 만큼만 받고, 호스트는 나머지를 `net_recv_ready` 뒤에 다시 낸다.
- **바깥에서 안으로의 연결.** 커널 워커는 `Kernel::net_accept(dest, peer)`로 게스트 리스너에 연결을 만든다. 커널이 `dest`에 맞는 리스너를 Linux의 바인딩 규칙대로 고른다. 와일드카드(`0.0.0.0`, `::`)에도 묶이고, `IPV6_V6ONLY`가 없는 `::`는 IPv4 목적지도 받는다. 리스너가 없으면 `ECONNREFUSED`, 백로그가 차면 `EAGAIN`이다. 미리보기가 이 길을 쓴다(9.2절).
- **인터페이스.** 부팅 때의 네트워크 네임스페이스에 네트워크 인터페이스가 둘 있다(`socket/netif.rs`). `lo`는 커널 안의 루프백이고(`127.0.0.1/8`, `::1/128`), `eth0`은 호스트의 중계를 대신한다. 그 주소 `10.0.2.15/24`와 `fd00::15/64`는 중계된 연결이 자기 주소로 알리는 값이다. 프로그램이 묻는 길은 둘이다. `AF_NETLINK`의 `NETLINK_ROUTE` 소켓은 `getifaddrs`와 `ip addr`가 보내는 링크 덤프(`RTM_GETLINK`)와 주소 덤프(`RTM_GETADDR`), 번호로 묻는 링크 하나에 답한다. 링크, 주소, 경로, 규칙, 이웃을 묻고 바꾸는 요청은 아래 네트워크 네임스페이스에 적는다. 바꾸려면 `CAP_NET_ADMIN`이 있어야 하고, 모르는 요청에는 `EOPNOTSUPP`를 담은 `NLMSG_ERROR`로 답한다. 소켓의 포트 번호는 프로세스 id이고, 그룹에 가입하면 바뀐 링크, 주소, 경로, 규칙, 이웃의 소식이 온다. 소켓의 `ioctl`은 `SIOCGIFCONF`, `SIOCGIFFLAGS`, `SIOCGIFADDR`, `SIOCGIFNETMASK`, `SIOCGIFBRDADDR`, `SIOCGIFMTU`, `SIOCGIFHWADDR`, `SIOCGIFINDEX`, `SIOCGIFNAME`, `SIOCGIFTXQLEN`에 답하고 `SIOCSIFFLAGS`, `SIOCSIFADDR`, `SIOCSIFNETMASK`, `SIOCSIFMTU`, `SIOCSIFTXQLEN`, `SIOCSIFHWADDR`, `SIOCADDRT`, `SIOCDELRT`로 바꾼다. IPv6 소켓의 `SIOCSIFADDR`과 `SIOCDIFADDR`은 IPv6 주소를 더하고 뺀다. `/proc/net/dev`, `/proc/net/if_inet6`, `/proc/net/route`, `/sys/class/net`은 읽는 쪽 네임스페이스의 것을 보인다.
- **포트 사건.** `listen`과 닫힘은 호스트에 `port_event`로 알려진다. 사건은 묶인 주소를 그대로 알린다. Vite는 `localhost`에 묶고 Node는 이를 `::1`로 풀 수 있으므로, 연결하는 쪽은 `127.0.0.1`을 가정하지 않고 커널이 아는 주소를 쓴다.
- **FIN 뒤의 RST.** 상대의 FIN을 받은 뒤 RST가 와도 읽기는 파일 끝을 돌려준다. Linux와 같다(`socket/mod.rs`).

### 6.7 터미널(tty)

PTY는 커널의 파일 종류다. `/dev/ptmx`를 열면 마스터가 생기고 `/dev/pts/<n>`이 슬레이브다. `termios`는 Linux 배치(`c_cc` 19칸)이고, 새 PTY는 Linux 드라이버의 기본 제어 모드를 받는다(`HUPCL` 제외).

처리하는 `ioctl`의 목록은 [시스템 콜 표](riscv64-syscalls.md)에 있고 구현은 `crates/system-core/src/syscall/tty.rs`다.

- **줄 규칙.** Linux의 `n_tty`를 따른다(`file/pty.rs`). 입력은 `ISTRIP`, `IUCLC`, `IGNCR`, `ICRNL`, `INLCR`, `PARMRK`를 거치고, 정규 모드에서는 `VERASE`, `VWERASE`, `VKILL`, `VLNEXT`, `VREPRINT`, `VEOF`, `VEOL`, `VEOL2`로 줄을 고친다. 지울 때는 `IUTF8`이면 글자 하나를, 탭이면 탭이 차지한 칸을 지우고, `ECHOE`, `ECHOK`, `ECHOKE`, `ECHOCTL`, `ECHOPRT`, `ECHONL`에 따라 보인다. 출력은 `OPOST` 아래에서 `ONLCR`, `OCRNL`, `ONOCR`, `ONLRET`, `OLCUC`, `XTABS`를 따르고 커널이 커서의 칸을 센다. 원시 모드의 읽기는 `VMIN`과 `VTIME`을 따른다.
- **멈춤과 시작.** `IXON`이면 `^S`가 출력을 멈추고 `^Q`(또는 `IXANY`면 아무 글자)가 다시 시작한다. `tcflow`로 멈춘 것은 `tcflow`로만 풀린다. 멈춘 동안의 반향은 기다렸다가 나간다.
- **줄 하나는 4096바이트까지다.** 그보다 길면 마지막 바이트만 바뀐다. 읽지 않은 입력이 차면 마스터가 쓴 것은 64 KiB까지 기다리고 그다음은 마스터의 쓰기가 기다린다.
- 줄 규칙이 `^C`, `^Z`, `^\`를 포그라운드 그룹의 시그널로 바꾼다. 시그널 문자가 큐를 비울 때도 마스터가 읽을 출력은 남는다. `NOFLSH`면 아무것도 비우지 않는다.
- **마스터의 것.** `TIOCPKT`를 켜면 마스터의 읽기가 상태 바이트로 시작하고, 큐를 비우거나 멈추거나 설정이 바뀐 것을 알린다. `EXTPROC`이면 줄을 고치는 일을 마스터 쪽에 맡긴다. `TIOCSIG`는 포그라운드 그룹에 시그널을 보낸다.
- **속도.** `TCGETS2`와 `TCSETS2`가 숫자로 된 속도를 주고받는다. 표에 없는 속도(`BOTHER`)도 그대로 돌려주지만 이 속도를 따르는 것은 없다.
- **`TIOCSTI`는 `CAP_SYS_ADMIN`이 있어야 한다.** 요즘 Linux처럼 `/proc/sys/dev/tty/legacy_tiocsti`가 0이면 나머지는 `EIO`다. 1이면 제 제어 터미널에만 넣을 수 있다.
- **`/dev/console`.** 마스터가 없는 터미널(5:1)이다. 쓴 것은 아무에게도 가지 않고, root가 `TIOCCONS`로 고른 PTY가 있으면 그리로 간다. 읽기는 기다리기만 한다.
- `TIOCEXCL`이면 root가 아닌 프로세스는 슬레이브를 다시 열 수 없다(`EBUSY`). 줄 규칙은 `N_TTY` 하나뿐이라 `TIOCSETD`로 다른 것을 고르면 `EINVAL`이다. 가상 콘솔(`/dev/tty1` 등)과 직렬 포트는 없다.
- 작업 제어는 Linux와 같다. 백그라운드 그룹이 터미널을 읽으면 `SIGTTIN`을 받는다. 세션 리더의 `TIOCNOTTY`는 `SIGHUP`과 `SIGCONT`를 보낸다.
- 크기 변경은 `TIOCSWINSZ`이고 커널이 `SIGWINCH`를 보낸다. 마스터를 닫으면 끊긴다.
- **시험.** `threads terminals`가 플래그마다 친 것, 보인 것, 읽은 것과 흐름 제어, 패킷 모드, 세션의 동작을 찍고 실제 Linux의 출력과 견준다(`pnpm test:elf`). `test:elf-root`는 less, nano, vim, readline을 쓰는 bash, tmux, htop, top, screen을 tmux 안에서 몰아 화면을 Linux에서 얻은 화면과 견준다. 브라우저에서는 `test:kernel-wasm-browser`가 Studio 터미널에서 Alpine의 vim으로 파일을 고친다.
- 페이지 쪽 터미널은 `KernelTerminal`(`packages/browser-host/src/kernel/kernel-terminal.ts`)이 마스터를 구동한다. 터미널 에뮬레이터가 실제 PTY를 구동하는 방식 그대로다.

### 6.8 시그널

Linux의 시그널 번호 전체, 처리기, 마스크, `sigaltstack`, `rt_sigtimedwait`, 프로세스 그룹과 세션으로의 전달을 구현한다. 처리기가 등록된 시그널이 재운 호출에 오면 커널이 그 호출을 `EINTR`로 끝내고, 이미 옮긴 바이트가 있으면 그 수를 돌려준다. 기본 동작이 종료인 시그널이면 프로세스를 끝낸다. JS에서 시그널이 처리기에 닿는 방식은 8.4절에 있다. 기본 동작이 코어인 시그널에는 riscv64 프로그램이 코어를 남길 수 있다(6.15절).
- `sigqueue`(`rt_sigqueueinfo`, `rt_tgsigqueueinfo`, `siginfo`를 준 `pidfd_send_signal`)는 보내는 쪽이 만든 `siginfo`를 그대로 싣는다. 다른 프로세스에는 `si_code`가 음수이고 `SI_TKILL`이 아닐 때만 보낼 수 있다(`EPERM`). `kill`이나 커널이 보낸 것처럼 꾸밀 수 있는 것은 자신에게 보낼 때뿐이다. 실시간 시그널은 보낸 수만큼 순서대로 쌓이고 표준 시그널은 하나만 남는다. 받는 프로세스에 쌓인 수가 보내는 쪽의 `RLIMIT_SIGPENDING`에 이르면 `EAGAIN`이다. signalfd는 값을 `ssi_int`와 `ssi_ptr`로 알린다.

- 임대(`F_SETLEASE`, `syscall/lease.rs`): 읽기 임대는 아무도 쓰려고 열지 않은 파일에, 쓰기 임대는 혼자 연 파일에 준다. 어긋나게 여는 쪽은 임대를 가진 쪽이 `SIGIO`를 받고 내놓을 때까지 기다린다. `O_NONBLOCK`이면 `EAGAIN`이다. `/proc/sys/fs/lease-break-time`초(45)가 지나면 커널이 거둔다.
- 파일의 속성 플래그(`FS_IOC_SETFLAGS`, `file_setattr`, `syscall/fileattr.rs`): immutable과 append-only를 지킨다. `CAP_LINUX_IMMUTABLE`이 있어야 바꾼다. 플래그는 커널의 메모리에 있어 재부팅하면 없어진다.
- 신호 구동 I/O: `O_ASYNC`(`F_SETFL`이나 `ioctl(FIOASYNC)`)가 켜지고 `F_SETOWN`으로 주인이 정해진 열린 파일은 읽거나 쓸 수 있게 될 때마다 주인에게 `SIGIO`를 보낸다. 주인은 프로세스이거나 음수로 준 프로세스 그룹이다. 신호는 주인을 정한 프로세스의 사용자가 신호를 보낼 수 있는 프로세스에만 간다(Linux의 `sigio_perm`): 그 실효 사용자가 root이거나, 실제·실효 uid가 받는 쪽의 실제·저장 uid와 같아야 한다. 대기 키를 깨우는 한 곳(`Sys::wake`)이 그 파일들을 본다. 파이프의 읽는 끝은 쓸 자리가 났다는 소식을 듣지 않고 쓰는 끝은 그 반대다. `FIOASYNC`는 준비됨을 기다릴 수 있는 파일(파이프, 소켓, pty, eventfd 등)에만 되고 일반 파일은 `ENOTTY`이다. `F_SETSIG`로 다른 시그널을 고르면 `si_fd`와 `si_band`가 어느 디스크립터의 무슨 일인지 알리고, `F_SETOWN_EX`는 스레드 하나를 주인으로 정한다. nginx의 마스터가 워커와의 채널에 이것을 쓴다.

### 6.9 호스트 경계

커널이 바깥에 요구하는 것은 `Host` 트레이트 하나다(`crates/system-core/src/host.rs`). 시계(`now`, `monotonic`), 난수, 깨움 요청(`wake_at`), CPU 수와 메모리 크기, 프로세스 시작과 정지(`start_process`, `stop_process`), 시그널 대기 알림(`signal_pending`), 감시 알림(`watch_ready`), 바깥 연결(`net_connect`, `net_send_ready`, `net_recv_ready`, `net_reset`), 포트 사건(`port_event`)이다. 저장소는 트레이트가 아니라 부팅 때 `Kernel::with_root`와 `with_stores`로 넘긴다.

- 브라우저에서는 wasm 가져오기 함수로 채우고(`crates/kernel-wasm/src/host.rs`), 시험은 시계와 난수를 고정한 가짜 호스트를 쓴다.
- 알림은 커널이 호출을 처리하는 도중에 나온다. 그래서 호스트는 그 안에서 커널을 다시 부르지 않는다. 브라우저의 커널 호스트는 `net_connect`만 바로 답하고 나머지는 서버 루프에 넘겨 호출이 끝난 뒤 처리한다(`packages/browser-host/src/kernel/kernel-host.ts`).
- 비동기로 끝나는 일(바깥 연결 완료, 실행기 소실)은 호스트가 나중에 `Kernel::host_event`로 알린다. 그 진입점이 대기열을 깨운다.
- 단조 시계는 커널 호스트 하나가 준다. 워커마다 `performance.timeOrigin`이 다르기 때문이다. 난수는 `getrandom`이 호스트의 `crypto.getRandomValues`로 채운다. 그 API는 호출당 65,536바이트까지라 나눠 부른다.

### 6.10 정체성과 기본값

| 항목 | 값 |
|---|---|
| `uname` | `Linux`, `nuriteo`, `6.12.0-nuriteo`, `wasm32` |
| 사용자 | 프로세스는 uid와 gid 1000, 보조 그룹 `[1000]`, umask 022로 시작한다. `/etc/passwd`의 홈은 `/home/user`. 호스트가 root로 시작한 프로세스만 uid 0이다(아래) |
| `RLIMIT_NOFILE` | 1024(소프트), 4096(하드) |
| `/etc/resolv.conf` | `nameserver 127.0.0.1`. 네트워크 게이트웨이가 있으면 부팅할 때 `10.0.2.3`으로 바꾼다 |
| 시간대 | UTC |

**사용자와 root.** 프로세스는 실제, 유효, 저장 uid와 gid, 그리고 보조 그룹을 가진다. 권한 검사와 새 파일의 소유자는 유효 id를 따르고, `getuid`와 시그널의 `si_uid`, `access`는 실제 id를 따른다. `setuid`, `setgid`, `setreuid`, `setregid`, `setresuid`, `setresgid`, `getresuid`, `getresgid`, `setgroups`가 Linux `kernel/sys.c`의 규칙대로 동작한다(`syscall/cred.rs`). uid 0은 권한 비트와 소유권에 막히지 않는다. 읽고 쓰기는 항상 되고, 실행은 실행 비트가 하나라도 있어야 된다. 남의 파일을 `chown`, `chmod`하고, 스티키 디렉터리에서 남의 파일을 지우고, 어느 프로세스에나 시그널을 보낸다.

시스템 콜로는 root가 될 수 없다. 호스트가 `Kernel::create_process_as`(워커 클라이언트의 `spawn(parent, { root: true })`)로 시작한 프로세스와 그 자식만 root다. `/usr`와 `/etc`에 배포판 파일을 놓는 설치가 이 길을 쓴다. root는 `setuid`로 사용자가 될 수 있고, 저장 id까지 바꾸면 돌아오지 못한다.

**능력(capability).** root가 통과하는 검사는 모두 유효 집합의 능력 하나를 묻는다(`task/caps.rs`). 파일 권한은 `CAP_DAC_OVERRIDE`와 `CAP_DAC_READ_SEARCH`, 남의 파일을 다루는 것은 `CAP_FOWNER`, `chown`은 `CAP_CHOWN`, 시그널은 `CAP_KILL`, id를 바꾸는 것은 `CAP_SETUID`와 `CAP_SETGID`, 우선순위와 실시간 정책은 `CAP_SYS_NICE`, 자원 한도는 `CAP_SYS_RESOURCE`, 장치 노드는 `CAP_MKNOD`, System V IPC는 `CAP_IPC_OWNER`, `trusted.*` 속성은 `CAP_SYS_ADMIN`이다. root로 시작한 프로세스는 전부를, 사용자는 아무것도 갖지 않는다. `capset`은 내려놓기만 한다. 허용 집합은 줄기만 하고 유효 집합은 그 안에 있어야 한다. uid가 바뀌면 Linux `cap_task_fix_setuid`대로 따라간다. 유효 uid가 0을 떠나면 유효 집합이 비고, 돌아오면 허용 집합이 다시 유효해지며, 세 uid가 모두 0을 떠나면 허용 집합도 빈다(`PR_SET_KEEPCAPS`면 남는다). `execve`는 root에게 경계 집합(`PR_CAPBSET_DROP`으로 줄인다)과 상속 집합을 주고 그 밖의 사용자에게는 아무것도 주지 않는다. `prctl`은 이 설정들과 `PR_SET_NO_NEW_PRIVS`, `PR_SET_DUMPABLE`을 받는다. 실행 파일이 주는 능력과 주변(ambient) 집합은 아래에 적었다. `capget`과 `capset`의 프레임은 64비트 집합 셋이고, 리눅스의 버전 헤더와 32비트 반쪽은 ELF 실행기가 옮긴다.

실행 파일의 set-user-ID와 set-group-ID 비트는 그 프로그램을 실행하는 프로세스의 유효 id를 파일의 주인과 그룹으로 바꾼다(`syscall/spawn.rs`의 `become_image`). 저장된 id와 파일 시스템 id가 유효 id를 따르고 실제 id는 그대로다. set-group-ID는 그룹이 실행할 수 있는 파일의 것만 따른다. `#!` 스크립트는 스크립트가 아니라 인터프리터 파일의 비트를 본다. `nosuid` 마운트(`/tmp`, `/dev`, `/proc`, `mount`로 붙인 tmpfs)의 파일과 `PR_SET_NO_NEW_PRIVS`를 한 프로세스에서는 비트가 아무 일도 하지 않는다. 그렇게 유효 id가 실제 id와 달라진 프로세스는 `PR_GET_DUMPABLE`이 0이고, ELF 실행기가 `AT_SECURE`를 1로 주어 C 라이브러리가 환경 변수를 믿지 않는다. `CAP_FSETID`가 없는 프로세스가 파일에 쓰거나 길이를 바꾸면 그 파일의 두 비트가 지워진다.

파일의 `security.capability` 속성도 권한을 준다(`task/caps.rs`의 `FileCaps`). 세 판을 모두 읽고, 허용, 상속, 유효 표시를 Linux `cap_bprm_creds_from_file`대로 합친다. 경계 집합 밖의 것을 주려는 파일은 유효 표시가 있으면 `EPERM`으로 실행되지 않는다. 사용자 네임스페이스 안에서 쓴 속성은 그 root의 id를 담은 3판으로 남고, 그 root가 있는 네임스페이스에서만 통한다. `nosuid` 마운트와 `PR_SET_NO_NEW_PRIVS`는 이것도 막는다. 파일에 쓰거나 길이나 주인을 바꾸면 속성이 지워진다. 주변 집합(`PR_CAP_AMBIENT`)은 허용되고 상속되는 능력만 담고, 권한을 주지 않는 파일을 실행할 때 허용과 유효 집합에 더해진다. 능력을 얻은 프로세스도 `PR_GET_DUMPABLE`이 0이고 `AT_SECURE`가 1이다. `newuidmap`처럼 파일 능력으로 권한을 얻는 프로그램이 이렇게 돈다.

Linux와 다른 점은 둘이다. id와 능력은 스레드가 아니라 프로세스의 것이다(libc가 어차피 모든 스레드에 적용한다). 보조 그룹은 32개까지다(Linux는 65536개). securebits는 `prctl`로 정하고 읽으며 `execve`와 uid를 바꿀 때의 규칙에 든다.

`HOME`은 커널이 정하지 않는다. 터미널과 Studio가 환경으로 넘기고, Node 계층은 환경에 없으면 `/etc/passwd`에서 읽는다.

관리용 호출은 다음과 같다.

- `sethostname`, `setdomainname`: `CAP_SYS_ADMIN`이 있는 프로세스가 64바이트까지 정하고 `uname`이 그것을 보고한다. Linux처럼 권한을 길이보다 먼저 본다.
- `setfsuid`, `setfsgid`: 파일 접근을 검사하는 사용자와 그룹이다. 실효 id가 바뀔 때마다 그것을 따르고, 따로 정하면 경로 탐색, 파일 생성과 소유, 확장 속성이 그 id로 검사된다(`Cred::for_files`). 호출은 바꾸지 못해도 오류 없이 이전 값을 돌려준다. root가 파일에 대해 다른 사용자가 되면 파일에 대한 권능(`CAP_DAC_OVERRIDE` 등)을 잃는다.
- `personality`: 값을 간직하고 자식이 물려받는다. 프로그램의 실행에는 영향이 없다.
- `syslog`: 커널 로그는 부팅 때 쓴 한 줄이다. 전부 읽기와 버퍼 크기는 누구나, 나머지는 `CAP_SYSLOG`가 있어야 한다. 메시지를 기다리는 읽기는 0을 돌려준다.
- `getrusage`: 프로세스, 기다린 자식들, 호출한 스레드의 사용자 시간과 시스템 시간을 준다. 프로세스와 스레드에는 호출 안에서 기다린 횟수(`ru_nvcsw`)도 준다. `/proc/<pid>/status`의 `voluntary_ctxt_switches`와 같은 수다. 나머지 항목은 0이다. 메모리와 페이지 폴트는 실행기의 것이어서 커널이 모른다.
- `swapon`, `swapoff`: 스왑이 없다. 권한이 없으면 `EPERM`, 있으면 `EINVAL`이다.
- `clock_settime`, `settimeofday`, `adjtimex`, `clock_adjtime`: 벽시계는 이 커널의 것이다. 호스트 시계보다 얼마나 앞서는지를 기억하고(`time::WallClock`), `CAP_SYS_TIME`이 있는 프로세스가 정한다. 호스트의 시계는 건드리지 않는다. `CLOCK_REALTIME`만 정할 수 있고 다른 시계는 `EINVAL`이다. Linux처럼 시각이 유효한지를 먼저 보고 권한을 본다. 시계가 정해지면 벽시계의 절대 시각에 맞춘 timerfd와 POSIX 타이머가 함께 움직이고, `TFD_TIMER_CANCEL_ON_SET`을 건 timerfd의 다음 `read`는 `ECANCELED`다. 이미 자고 있는 절대 시각 `clock_nanosleep`과 시한이 있는 futex, 메시지 큐 대기는 움직이지 않는다. `adjtimex`는 누구나 읽고, 바꾸는 것은 관리자다. 바꾼 값(주파수, 상태, 틱)은 기억해 돌려줄 뿐이고 `ADJ_SETOFFSET`만 시계를 옮긴다. 시계를 서서히 맞추는 일(slew)은 없다. 시간대(`tz`)는 기억해 `gettimeofday`가 돌려준다.
- `reboot`: `CAP_SYS_BOOT`이 있는 프로세스가 Linux의 매직 넘버와 함께 부른다. 권한을 먼저 보고(`EPERM`) 매직 넘버와 명령을 본다(`EINVAL`). 재시작, 정지, 전원 끄기는 Linux가 컨테이너 안에서 하듯 모든 프로세스를 `SIGKILL`로 끝낸다. 부른 프로세스도 끝난다. 커널의 init(pid 1)은 남고, 다시 시작하는 일은 호스트의 몫이다. Ctrl-Alt-Del 설정(`CAD_ON`, `CAD_OFF`)은 받고 아무 일도 하지 않는다. `KEXEC`과 `SW_SUSPEND`는 `EINVAL`이다.
- init: pid 1은 커널이 가진 프로세스이고 프로그램이 아니다. 부모를 잃은 프로세스는 init의 자식이 되고, 그렇게 끝난 프로세스는 기다리는 이 없이 곧 사라진다. init은 시그널로 끝나지 않는다.
  - `prctl(PR_SET_CHILD_SUBREAPER)`를 부른 프로세스는 자손의 고아를 init 대신 물려받는다. 끝나는 프로세스의 조상 가운데 가장 가까운, 살아 있는 subreaper가 새 부모다. 이미 끝난 자식도 넘어가서 `SIGCHLD`가 가고 `wait4`로 거둔다. 설정은 `fork`로 물려지지 않고 `execve`를 넘어 남는다. tini 같은 컨테이너 init과 서비스 관리자가 쓰는 방식이다.
- 쿼터(`quotactl`, `quotactl_fd`), NUMA(`mbind`, `get_mempolicy`, `set_mempolicy`, `migrate_pages`, `move_pages`) 호출은 `ENOSYS`이다. 그 기능 없이(`CONFIG_QUOTA`, `CONFIG_NUMA`) 빌드한 Linux가 내는 값이고, 프로그램은 이 값을 보고 기능 없이 간다.
- `rseq`: `ENOSYS`이다. 등록만 받는 `rseq`는 두지 않는다. `rseq`를 믿는 프로그램은 같은 CPU 번호를 받은 스레드가 동시에 돌지 않고 선점되면 커널이 임계 구간을 되돌린다고 여기는데, 스레드는 호스트의 워커여서 커널이 그 둘을 지킬 수 없다. `ENOSYS`는 그 기능 없이 빌드한 Linux의 값이어서 glibc는 `rseq` 없이 간다.
- `membarrier`: 다른 스레드가 모두 한 번씩 메모리 장벽을 지난 뒤에 돌아온다(`syscall/barrier.rs`, `address-space.md` 10.2).
- `userfaultfd`, `mseal`, 보호 키: `address-space.md` 10절에 있다.
- 프로세스에 온 시그널은 그것을 막지 않은 스레드가 받는다. 주 스레드가 막지 않았으면 주 스레드이고, 아니면 막지 않은 첫 스레드다(`task/control.rs`의 `picks`). 모두가 막았으면 프로세스에 남아 있다가 마스크를 푼 스레드나 `sigtimedwait`로 기다리는 스레드가 가져간다.
- seccomp: 스레드가 자기 호출에 거는 제한이다(`task/seccomp.rs`, `syscall/seccomp.rs`). 모드와 필터는 커널이 스레드마다 간직하고, 스레드가 만드는 스레드와 프로세스가 물려받으며 `execve`를 넘어 남는다. 한번 건 것은 풀 수 없다.
  - 엄격 모드(`SECCOMP_SET_MODE_STRICT`, `prctl(PR_SET_SECCOMP, 1)`)는 `read`, `write`, `exit`, `rt_sigreturn`만 통과시키고 다른 호출을 한 스레드를 `SIGKILL`로 끝낸다.
  - 필터 모드(`SECCOMP_SET_MODE_FILTER`)는 고전 BPF 프로그램이다. `no_new_privs`나 `CAP_SYS_ADMIN`이 있어야 걸 수 있다(`EACCES`). 프로그램은 Linux가 받는 것만 받는다. seccomp에 허용된 명령만 있고, 점프가 프로그램 안에 머물고, 쓰지 않은 칸을 읽지 않고, 끝이 반환이어야 한다(`EINVAL`). 필터는 `struct seccomp_data`(호출 번호, `AUDIT_ARCH_RISCV64`, 호출한 자리, 인자 여섯)를 읽고 판정을 돌려준다. 필터가 여럿이면 가장 엄한 판정이 이긴다.
  - 판정: `ALLOW`와 `LOG`는 호출을 한다. `ERRNO`는 호출 없이 그 errno를 돌려준다. `TRAP`은 호출 없이 스레드에 `SIGSYS`를 보낸다(`si_code`는 `SYS_SECCOMP`, `si_syscall`, `si_arch`, `si_call_addr`, `si_errno`). 막거나 무시해도 피할 수 없다. `KILL_THREAD`는 스레드를, `KILL_PROCESS`와 모르는 판정은 프로세스를 `SIGSYS`로 끝낸다. `TRACE`와 `USER_NOTIF`는 추적자가 없을 때처럼 `ENOSYS`다.
  - `SECCOMP_FILTER_FLAG_TSYNC`는 프로세스의 모든 스레드에 건다. 호출한 스레드에 없는 필터를 가진 스레드가 있으면 아무것도 바꾸지 않고 그 스레드의 id를 돌려준다. 알림 받는 디스크립터(`NEW_LISTENER`)는 없다(`EINVAL`).
  - 판정은 호출을 하는 쪽에서 묻는다. 프로그램의 호출 번호와 인자를 그대로 가진 것은 실행기이기 때문이다. 실행기는 프로세스에 모드가 걸려 있으면 호출마다 `nuriteo_seccomp`로 `seccomp_data`를 가져와 답대로 한다. 모드가 없는 프로세스는 묻지 않으므로 드는 것이 없다. 실행기는 프로그램이 건드릴 수 없는 호스트 코드여서 이 물음을 건너뛸 길이 프로그램에 없다.
- I/O 우선순위(`ioprio_get`, `ioprio_set`, `syscall/sched.rs`): nice 값처럼 간직하고 알려 줄 뿐 I/O에는 영향이 없다. 프로세스마다 하나이고(Linux는 스레드마다) 자식이 물려받는다. 실시간 클래스는 `CAP_SYS_ADMIN`이나 `CAP_SYS_NICE`가 있어야 한다. 여럿을 물으면 Linux `ioprio_best`처럼 가장 좋은 것을 준다.
- 네임스페이스(`task/ns.rs`, `task/userns.rs`, `syscall/ns.rs`): Linux의 여덟 가지(UTS, IPC, 마운트, PID, 사용자, 네트워크, cgroup, 시간)를 모두 만들 수 있다. `unshare(1)`, `nsenter(1)`, `ip`와 고치지 않은 bubblewrap이 이 위에서 컨테이너를 만든다(`elf-root.test.ts`). 마운트 네임스페이스는 마운트 절에 있다.
  - Linux처럼 스레드마다 네임스페이스가 있다. 사용자와 PID 네임스페이스는 프로세스의 것이라 스레드가 여럿이면 `unshare`와 `setns`가 `EINVAL`이다. 마운트 네임스페이스와 루트, 작업 디렉터리, umask는 스레드 하나가 떼어 나갈 수 있다(`unshare(CLONE_FS)`, `unshare(CLONE_NEWNS)`, `Task::apart`). 떼어 나간 스레드는 `/proc/<pid>/task/<tid>`의 `cwd`, `root`, `mounts`, `mountinfo`, `ns`에 제 것이 보이고, 그 스레드가 `execve`하면 프로세스의 것이 된다. Go로 쓴 런타임이 스레드 하나만 옮겨 일을 시킨다. 스레드가 만든 스레드와 프로세스는 같은 곳에서 시작한다. `/proc/sys/kernel/hostname`은 읽는 프로세스의 첫 스레드 것을 보인다.
  - 새 네임스페이스는 사용자 네임스페이스를 빼고 `CAP_SYS_ADMIN`이 있어야 만든다. `CLONE_NEWUSER`를 함께 주면 사용자 네임스페이스가 먼저 생기므로 권한 없는 사용자도 나머지를 만든다. `unshare(CLONE_NEWUTS)`는 지금 이름을 그대로 가진 새 네임스페이스로 옮긴다. `unshare(CLONE_NEWIPC)`는 빈 네임스페이스로 옮긴다. 키와 id는 그 안에서만 통하고, id는 네임스페이스가 달라도 겹치지 않는다(Linux는 네임스페이스마다 따로 센다). 스레드도 열린 파일도 남지 않은 IPC 네임스페이스는 끝나고, 그 안의 큐와 세마포어는 없어지며 공유 메모리는 붙어 있는 프로세스가 뗄 때 없어진다. `CLONE_FILES`와 `CLONE_FS`는 다른 프로세스와 나누던 디스크립터 표와 위치를 떼어 복사본을 갖게 한다. 이 둘과 스레드가 나눠 쓰는 것의 플래그는 스레드가 여럿이면 `EINVAL`이다. Linux는 스레드가 여럿이어도 디스크립터 표와 작업 디렉터리를 떼어 주지만 여기서는 그 둘이 프로세스의 것이다. `CLONE_SYSVSEM`은 받기만 하고 `SEM_UNDO`를 되돌리지 않는다.
  - `clone`과 `clone3`도 `CLONE_NEW*`를 모두 받고, 자식은 처음부터 그 안에 있다. `CLONE_NEWPID`로 만든 자식은 pid 1이다. `CLONE_PARENT`, `SIGCHLD`가 아닌 종료 신호(`__WCLONE`, `__WALL`), `clone3`의 `set_tid`, `CLONE_INTO_CGROUP`, `CLONE_CLEAR_SIGHAND`, `CLONE_PIDFD`가 있다. 스레드를 만들 때의 `CLONE_NEW*`는 `EINVAL`이다. `CLONE_VM | CLONE_VFORK`의 자식은 부모의 메모리를 쓰는 것처럼 보인다. 메모리는 복사본이지만, 자식이 `execve`하거나 끝나기 전에 자식의 실행기가 바뀐 바이트를 커널을 거쳐 부모에게 넘기고(`nuriteo_vfork_give`, 한 번에 256 KiB까지) 부모는 그때까지 기다린다(`nuriteo_vfork_wait`). 그 사이에는 자식만 돌므로 프로그램은 차이를 알 수 없다. 자식이 메모리를 바꾸고 나서 다른 프로세스에게 알려도 부모는 자식이 끝나야 본다. `CLONE_VFORK` 없이 프로세스 사이에서 메모리를 나누는 `CLONE_VM`은 프로세스마다 기계의 메모리가 따로라 `EAGAIN`이고, `CLONE_VM` 없는 `CLONE_FILES`와 `CLONE_FS`는 정말로 나눈다. 디스크립터 표(`FdTable`)와 위치(`Place`: 루트, 작업 디렉터리, umask)는 여러 프로세스가 가리킬 수 있는 값이고, 마지막 프로세스가 놓을 때 닫힌다. 자식의 실행기는 부모의 상태를 파이프로 읽고 그 끝을 닫으므로, `CLONE_FILES`로 만든 자식은 복사본을 갖고 시작해 시그널 마스크를 되돌리는 때, 곧 프로그램이 이어 돌기 바로 전에 부모의 표로 바꾼다(`Process.joins`). `execve`는 디스크립터 표만 떼어 낸다. 위치를 나누는 프로세스가 실행한 set-user-ID 프로그램은 `CAP_SETUID`가 없으면 권한을 얻지 못한다. 다른 프로세스가 그 루트를 바꿀 수 있기 때문이다.
  - `/proc/<pid>/ns`에는 Linux와 같은 열 개의 링크가 있다. 부팅 때부터 있는 네임스페이스의 번호는 Linux의 고정 번호다(`uts:[4026531838]` 등). 링크를 열면 네임스페이스의 파일이고, 열려 있는 동안 그 네임스페이스는 스레드가 없어도 남는다. 그 파일의 `ioctl`은 `NS_GET_USERNS`, `NS_GET_PARENT`, `NS_GET_NSTYPE`, `NS_GET_OWNER_UID`에 답한다. 파일은 nsfs가 아니라 anon inode의 파일시스템에 있다.
  - `setns`는 네임스페이스의 파일이나 pidfd를 받는다. 들어갈 네임스페이스의 주인인 사용자 네임스페이스와 지금 있는 사용자 네임스페이스에서 `CAP_SYS_ADMIN`이 있어야 한다. 이미 있는 사용자 네임스페이스에 다시 들어가는 것은 Linux처럼 `EINVAL`이다.
  - 사용자 네임스페이스(`UserNsRef`): 커널은 늘 부팅 때의 네임스페이스가 보는 id를 갖고 있고, 시스템 콜의 경계에서 부른 쪽의 id로 바꾼다(`uid_in`, `uid_out`: `getuid`, `stat`, `chown`, `SCM_CREDENTIALS`, `/proc/<pid>/status` 등). 대응이 없는 id는 65534로 보이고, 대응이 없는 id로 `chown`하거나 `setuid`하면 `EINVAL`이다.
    - 만드는 데 권한이 필요 없고, 만든 프로세스는 그 안에서 모든 capability를 갖는다. capability는 그 네임스페이스와 그 아래, 그것이 주인인 다른 네임스페이스에만 통한다. 그래서 안의 root는 `sethostname`을 부팅 때의 UTS 네임스페이스에는 못 하고 함께 만든 것에는 한다. 파일에 대한 권한(`CAP_DAC_OVERRIDE` 등)은 주인과 그룹이 모두 대응된 파일에만 통한다.
    - `uid_map`, `gid_map`, `projid_map`은 한 번만 쓴다. 권한 없는 사용자는 자기 id 하나만 대응시키고, `gid_map`은 `setgroups`에 `deny`를 쓴 뒤에 쓴다. 깊이는 Linux와 같은 데까지이고 넘으면 `ENOSPC`다. `/proc/sys/user/max_*_namespaces`가 사용자마다의 수를 막는다(`ENOSPC`).
    - 안에서 붙일 수 있는 것은 tmpfs, bind와, 그 네임스페이스를 주인으로 둔 `proc`(PID), `sysfs`(네트워크), `mqueue`(IPC), `cgroup2`(cgroup)다. 이미지와 `devtmpfs`는 기계의 root만 붙인다.
  - 네트워크 네임스페이스(`NetNs`): 새것에는 꺼진 `lo` 하나만 있다. 켜기 전에는 `127.0.0.1`로 연결하면 `ENETUNREACH`다. 포트, 추상 Unix 소켓 이름, `/proc/net`이 나뉘므로 같은 포트를 네임스페이스마다 열고, 한쪽의 서버는 다른 쪽에서 닿지 않는다. 소켓은 만든 네임스페이스에 남는다. 프로세스가 옮겨 가도 그렇다.
    - 네임스페이스의 파일은 bind로 붙일 수 있고(nsfs), 붙어 있는 동안 네임스페이스가 남는다. `ip netns add`와 `ip netns exec`, podman이 이것을 쓴다.
    - **패킷의 길**(`inet/`). 네임스페이스를 넘는 것은 진짜 패킷으로 간다. 같은 네임스페이스의 소켓끼리는 지금처럼 바로 잇고, 부팅 때의 네임스페이스에서 밖으로 나가는 것은 호스트의 중계로 간다. 패킷은 한 줄로 서고(`Wire`), 시스템 콜이 끝날 때와 타이머에 이어서 처리한다. 한 번에 나르는 양과 프레임이 지나는 링크의 수에 끝이 있어서, 브리지를 고리로 이어도 커널이 멈추지 않는다. 한도는 [바깥 네트워크](network.md) 11절에 있다.
      - 링크: `veth` 쌍, `bridge`(주소를 배우고 5분 뒤 잊는다), `dummy`, `tun`과 `tap`. 이더넷 프레임, ARP와 IPv6의 이웃 찾기, 이웃의 상태가 있다.
      - IPv4와 IPv6: 조각내기와 모으기, TTL, 경로 표와 규칙(`ip route`, `ip rule`), `net.ipv4.ip_forward`와 `net.ipv6.conf.*.forwarding`에 따른 전달, 닿지 못할 때의 ICMP 오류. 오류는 소켓의 `SO_ERROR`가 되고 `IP_RECVERR`를 켠 소켓은 `MSG_ERRQUEUE`로 읽는다.
      - TCP: 연결, 창과 그 배율, 혼잡 제어(느린 시작), 재전송, 재설정, 반만 닫기. 선택 확인(SACK)은 없고, 순서가 어긋난 세그먼트는 버려 다시 받는다.
      - ICMP 소켓(`net.ipv4.ping_group_range` 안의 그룹)과 원시 소켓(`CAP_NET_RAW`).
    - **netfilter**(`inet/nft.rs`, `inet/nfnl.rs`). `nft`와 netavark가 쓰는 nftables의 netlink를 받는다. 표의 종류는 `ip`, `ip6`, `inet`이고, 사슬은 `filter`, `nat`, `route`와 훅 다섯이다. 묶음(batch)은 모두 되거나 하나도 되지 않는다. 식은 `payload`, `meta`, `ct`, `cmp`, `bitwise`, `lookup`, `immediate`, `counter`, `limit`, `log`, `reject`, `masquerade`, `snat`과 `dnat`, `redirect`, `fib`이고, 집합은 구간과 맵, 판정 맵까지 된다. 연결 추적은 TCP, UDP, ICMP를 안다. 추적하는 연결은 `conntrack`이 쓰는 netlink(`inet/ctnl.rs`)로 읽고 지운다. 만들거나 고치는 것은 `EOPNOTSUPP`이고, 새 연결을 알리는 사건은 없다. 그 밖(flowtable, 이름 있는 객체, 시간이 지나면 빠지는 원소, 패킷 고쳐 쓰기)은 그것이 없는 커널처럼 `EOPNOTSUPP`나 `ENOENT`다.
      - `iptables`(`iptables-nft`)가 쓰는 xt 모듈은 `match`와 `target` 식으로 통째로 온다(`inet/xt.rs`). 있는 `match`는 `addrtype`, `comment`, `connmark`, `conntrack`, `icmp`, `icmp6`, `iprange`, `length`, `limit`, `mark`, `multiport`, `owner`, `physdev`, `pkttype`, `state`, `statistic`, `tcp`, `udp`이고, `target`은 `CHECKSUM`, `CONNMARK`, `DNAT`, `LOG`, `MARK`, `MASQUERADE`, `NFLOG`, `REDIRECT`, `REJECT`, `SNAT`, `TRACE`다. `LOG`, `NFLOG`, `TRACE`는 받기만 하고 적을 곳이 없으며, `CHECKSUM`은 체크섬이 늘 맞으므로 할 일이 없다. 구조체의 길이가 그 판과 다르면 `EINVAL`, 없는 모듈(`set` 등)은 `ENOENT`다. 옛 `iptables-legacy`의 `setsockopt`는 그 모듈이 없는 커널처럼 `ENOPROTOOPT`다.
    - **`/dev/net/tun`**(`inet/tun.rs`, `syscall/tundev.rs`). `TUNSETIFF`로 `tun`이나 `tap` 인터페이스를 만들고 패킷을 읽고 쓴다. 파일을 닫으면 인터페이스도 없어지고, `TUNSETPERSIST`(`ip tuntap add`)면 남는다. 파일 여럿을 한 인터페이스에 붙이기(`IFF_MULTI_QUEUE`)와 체크섬을 미루는 머리(`IFF_VNET_HDR`)는 `EINVAL`이다.
    - 호스트의 중계(`eth0`)는 부팅 때의 네임스페이스에만 있다. 다른 네임스페이스의 패킷은 `masquerade` 등으로 `eth0`의 주소를 얻어야 나가고, 그때도 같은 게이트웨이의 같은 정책을 지난다([네트워크](network.md) 3절).
    - **다른 것 위의 인터페이스**(`inet/upper.rs`): 802.1Q VLAN과 macvlan(`private`, `vepa`, `bridge`). 아래의 것이 없어지면 함께 없어진다. 호스트의 중계(`eth0`) 위에는 만들 수 없다(`EOPNOTSUPP`). 그 너머는 이더넷이 아니기 때문이다. `ip link add`가 `EOPNOTSUPP`로 거절하는 것은 `ipvlan`, `macvtap`, `vxlan`, `bond`, `gre`, `sit`, `ipip`, `vcan`, `wireguard`, macvlan의 `passthru`와 `source`다. 802.1ad는 `EPROTONOSUPPORT`이고, `ip tunnel add`는 그 드라이버가 없는 커널의 답을 받는다.
    - **`AF_PACKET`**(`socket/link.rs`, `inet/tap.rs`, `syscall/packet.rs`): `SOCK_RAW`와 `SOCK_DGRAM`. 네임스페이스의 주인인 사용자 네임스페이스에서 `CAP_NET_RAW`가 있어야 한다. 프로토콜과 인터페이스로 고르고, 필터(`SO_ATTACH_FILTER`)와 `PACKET_AUXDATA`, `PACKET_STATISTICS`, `PACKET_IGNORE_OUTGOING`, `PACKET_RX_RING`(`TPACKET_V1`, `V2`)이 있다. 링은 프로그램의 메모리라 실행기가 기다리는 호출 앞뒤에서 채운다(`elf/packet.ts`). 없는 것은 `TPACKET_V3`(`EINVAL`, libpcap은 V2로 내려온다), `PACKET_TX_RING`과 `PACKET_FANOUT`(`ENOPROTOOPT`), 옛 `SOCK_PACKET`(`ESOCKTNOSUPPORT`)이다. `tcpdump`, `arping`, busybox의 `udhcpc`와 `udhcpd`가 돈다. 같은 네임스페이스의 TCP와 UDP는 패킷 없이 바로 이어지므로 `tcpdump -i lo`에 보이지 않고, 밖으로 중계되는 연결도 `eth0`에 보이지 않는다.
    - `NETLINK_GET_STRICT_CHK`를 켠 소켓의 경로와 주소 덤프는 물은 표, 프로토콜, 인터페이스의 것만 온다.
    - 없는 것: 브리지의 STP, 길이 여럿인 경로, `/proc/net/tcp`. 바깥 브라우저에서 여는 미리보기는 `dnat` 규칙을 지나지 않으므로 `podman run -p`로 연 포트는 기계 안에서만 닿는다.
  - 시간 네임스페이스: `unshare(CLONE_NEWTIME)`은 자식이 시작할 곳만 바꾼다. 들어간 프로세스가 없을 때 `/proc/<pid>/timens_offsets`로 `CLOCK_MONOTONIC`과 `CLOCK_BOOTTIME`을 옮기며, 시계가 0보다 앞이 되면 `ERANGE`다. 기한을 절대 시각으로 주는 대기와 타이머, `/proc/uptime`, `sysinfo`가 이를 따른다.
  - cgroup 네임스페이스: 만들 때 있던 그룹이 루트로 보인다. `/proc/<pid>/cgroup`의 경로와 `/sys/fs/cgroup`이 읽는 쪽을 따르고, 밖의 그룹은 `/..`로 시작한다.
  - PID 네임스페이스(`PidNs`)는 그 안의 프로세스와 스레드에 1부터 번호를 매긴다. 커널 안의 번호는 하나뿐이고(부팅 때의 네임스페이스가 보는 번호), 네임스페이스마다 그 번호와 자기 번호의 대응표를 둔다. 프로세스는 자기 네임스페이스와 그 위의 모든 네임스페이스에서 번호를 받고, 번호는 한 네임스페이스 안에서 다시 쓰이지 않는다. 시스템 콜이 받는 pid는 부른 쪽의 번호로 읽고 돌려주는 pid는 부른 쪽의 번호로 바꾼다(`pid_in`, `pid_out`: `kill`, `wait4`, `getppid`, `setpgid`, `sched_*`, `fcntl(F_SETOWN)`, `TIOCSPGRP`, `SO_PEERCRED`, `siginfo`의 `si_pid` 등). 보이지 않는 프로세스의 번호는 0이고, 없는 번호를 가리키면 `ESRCH`다.
    - `unshare(CLONE_NEWPID)`는 부른 프로세스를 옮기지 않는다. 그 뒤에 만드는 자식이 새 네임스페이스에서 시작하고(`/proc/<pid>/ns/pid_for_children`), 첫 자식이 그 네임스페이스의 init(pid 1, `getppid`는 0)이다. 한 프로세스가 한 번만 부를 수 있고 스레드가 여럿이면 `EINVAL`이다. `setns`도 자식이 시작할 곳만 바꾸며, 자기 네임스페이스나 그 아래로만 들어간다.
    - 네임스페이스의 init은 핸들러를 두지 않은 신호를 받지 않는다. 같은 네임스페이스에서 보낸 `SIGKILL`과 `SIGSTOP`도 닿지 않고, 바깥에서 보낸 그 둘과 자기 잘못으로 난 신호(`SIGSEGV` 등)만 듣는다. 막아 둔 신호는 남아서 `sigtimedwait`로 받을 수 있다(BusyBox init이 그렇게 받는다). init이 끝나면 그 안의 모든 프로세스가 `SIGKILL`로 끝나고, 그 네임스페이스에서는 더 프로세스를 만들 수 없다(`ENOMEM`). 고아는 같은 네임스페이스의 subreaper나 init이 물려받는다. 안에서 부른 `reboot`는 기계가 아니라 네임스페이스를 끝낸다: init이 다시 시작이면 `SIGHUP`, 끄기면 `SIGINT`로 죽은 것으로 부모에게 보인다.
    - `/proc`은 그것을 마운트한 프로세스의 네임스페이스로 보인다. 목록과 `/proc/<n>`의 번호, `self`, `status`의 `Pid`·`PPid`·`NSpid`·`NStgid`, `stat`이 그 네임스페이스의 번호다. 안에서 자기 번호로 보려면 새로 마운트해야 하며 `unshare --mount-proc`이 그렇게 한다. 그 네임스페이스에 없는 프로세스에게 `self`는 `ENOENT`다. `unshare -p -f --mount-proc /sbin/init`으로 BusyBox init이 pid 1로 `inittab`을 돌리고 `poweroff`로 끝난다. 그 `inittab`이 OpenRC를 부르면 Alpine의 부팅 순서가 그대로 돈다: `openrc sysinit`, `boot`, `default`가 `/run`과 `/dev/shm`을 붙이고 호스트 이름을 정하고 `start-stop-daemon`으로 서비스를 띄우며, `rc-status`와 `rc-service`가 그 상태를 읽고, `openrc shutdown`이 서비스를 멈추고 남은 프로세스를 끝낸다(`elf-root.test.ts`). 커널 쪽에서 따로 맞춘 것은 없다. systemd는 돌려 보지 않았다.
- 제어 그룹(cgroup v2, `task/cgroup.rs`, `vfs/cgroupfs.rs`, `syscall/cgroup.rs`): `/sys/fs/cgroup` 아래 디렉터리가 그룹이고 프로세스는 하나의 그룹에 있다. 부팅 때는 모두 루트 그룹에 있고 자식은 부모의 그룹에서 시작한다.
  - `mkdir`이 그룹을 만들고 `rmdir`이 지운다(프로세스나 하위 그룹이 있으면 `EBUSY`). `cgroup.procs`에 pid를 쓰면(0은 자기 자신) 그 프로세스가 옮겨 간다. `/proc/<pid>/cgroup`은 `0::/경로`다. `cgroup.max.depth`와 `cgroup.max.descendants`를 넘는 `mkdir`은 `EAGAIN`이다.
  - 컨트롤러는 `cpu`, `memory`, `pids` 셋이다. 그룹에는 부모가 `cgroup.subtree_control`로 켠 컨트롤러의 파일만 있고, 끄면 그 값은 잊힌다. 자기에게 없는 것을 켜면 `ENOENT`, 아래에서 켜 둔 것을 끄면 `EBUSY`다. 나눠 주는 그룹은 프로세스를 직접 갖지 않는다(`EBUSY`). Linux처럼 `cpu`와 `pids`만은 프로세스가 있는 그룹에서도 켤 수 있는데, 그러면 그 그룹은 `domain threaded`, 아래 그룹은 `domain invalid`가 되어 프로세스를 받지 않는다(`EOPNOTSUPP`). 스레드를 따로 옮기는 스레드 모드는 없다: `cgroup.type`에 `threaded`를 쓰면 `EOPNOTSUPP`다.
  - 위임: 그룹과 그 파일은 만든 사용자의 것이고 `chown`과 `chmod`로 넘겨준다. 디렉터리와 `cgroup.procs`, `cgroup.subtree_control`을 받은 사용자는 그 아래에 그룹을 만들고 컨트롤러를 켠다. 프로세스를 옮기려면 두 그룹의 공통 조상의 `cgroup.procs`에도 쓸 수 있어야 하므로(`EACCES`) 바깥에서 들여오거나 내보내지 못한다. 부팅 때의 마운트는 systemd처럼 `nsdelegate`다: cgroup 네임스페이스 안에서는 그 루트 밖과 주고받지 못하고(`ENOENT`), 그 루트의 제한 파일은 root도 쓰지 못한다(`EPERM`). 처음 네임스페이스에서 이 옵션 없이 다시 붙이면 꺼진다. `cgroup.procs`에 쓰는 권한은 Linux처럼 그 파일을 연 쪽의 것으로 본다: 권한이 더 많은 프로세스가 디스크립터를 넘겨받아 대신 써도 늘지 않는다. 부팅 때 사용자에게 넘겨 둔 그룹은 없다.
  - `pids.max`: 그 그룹이나 위 그룹이 가득 차면 프로세스와 스레드를 새로 만드는 호출이 root에게도 `EAGAIN`이고 `pids.events`에 센다. 이미 있는 프로세스를 옮겨 오는 것은 막지 않는다. `pids.peak`는 가장 많았던 수다.
  - `cpu.max`: 한 주기에 쓸 시간을 다 쓴 그룹은 그 주기가 끝날 때까지 얼린 그룹처럼 선다(`cgroup.events`에는 나오지 않는다). 여기서 CPU 시간은 스레드가 커널에서 기다리지 않는 동안의 시간이라, 호스트가 바빠서 못 돈 시간도 쓴 것으로 친다. 스레드는 명령과 명령 사이에서 신호를 보듯 이를 보므로 조금 더 쓸 수 있고, 더 쓴 만큼은 다음 주기에서 뺀다. 여러 주기에 걸친 몫은 그래서 맞는다(`task/cgroup.rs`의 `Bandwidth`). wasm 프로그램은 다음 시스템 호출에서야 선다. `cpu.stat`은 쓴 시간(끝났거나 옮겨 간 프로세스의 것까지, 사용자 시간과 시스템 시간을 나눠서), 주기 수, 멈춘 횟수와 시간이다.
  - `cpu.weight`와 `cpu.weight.nice`는 받아서 돌려주기만 한다. 스레드를 어디서 얼마나 돌릴지는 호스트가 정한다.
  - `memory.max`(`task/oom.rs`): 그룹의 프로세스가 쓰는 메모리가 넘으면 `oom_score_adj`를 더해 가장 많이 쓰는 것이 `SIGKILL`로 끝난다(`memory.oom.group`이면 그룹 전체). 메모리는 러너의 것이라 커널은 페이지를 만지는 순간을 모른다. 그래서 매핑한 크기가 제한을 넘는 그룹에서만 러너에게 0이 아닌 페이지를 세게 하고(`nuriteo_sigtake`가 시키고 `nuriteo_memory`가 답한다), 센 값만 제한과 견준다. 매핑이 늘어 넘었을 수 있으면 바로, 아니면 돌고 있는 동안 0.25초마다 다시 센다. 그 사이에는 제한보다 많이 쓸 수 있다. 세는 것은 riscv64 프로그램뿐이고 wasm 프로그램은 제한으로 끝나지 않는다. 읽기만 했거나 0을 쓴 페이지는 세지 못하고, 공유 메모리는 프로세스마다 센다. 파일 내용(tmpfs 포함)과 커널이 쓰는 메모리는 세지 않으므로 `memory.stat`은 `anon`만 값이 있다.
  - `memory.high`를 넘은 그룹에서 메모리를 더 쓴 프로세스는 잠시 선다. 되찾을 페이지가 없으므로 Linux가 되찾고도 모자랄 때 하는 일만 남는다. 기다리는 시간은 Linux의 식(넘은 비율의 제곱, 64페이지마다)을 따르고 한 번에 2초를 넘지 않으며, 10밀리초 이하면 기다리지 않는다. 서는 방식은 `cpu.max`와 같고 `cgroup.events`에는 나오지 않는다. 늘어난 양은 러너가 세었을 때만 알므로 만지는 순간이 아니라 다음에 센 때에 늦춘다. 넘은 횟수는 `memory.events`에 센다. `memory.low`, `memory.min`, `memory.swap.max`는 받아서 돌려주기만 한다: 되찾을 페이지도 스왑도 없다.
  - `cgroup.events`, `memory.events`, `pids.events`가 바뀌면 inotify의 `IN_MODIFY`로 안다. 그룹을 만들고 지우는 것은 부모 디렉터리의 `IN_CREATE`와 `IN_DELETE`다. `poll`은 Linux의 kernfs를 따른다: 언제나 읽을 수 있고, 바뀐 뒤 처음부터 다시 읽을 때까지 `POLLPRI`와 `POLLERR`가 더 선다.
  - 없는 것: `io`, `cpuset`, `hugetlb`, `rdma`, `misc` 컨트롤러, 압력 정보(`*.pressure`), `memory.reclaim`, `cpu.max.burst`, `cpu.idle`, `cgroup.threads`에 쓰기, v1 계층.
  - 트리는 `/sys/fs/cgroup`에 붙은 `cgroup2` 파일 시스템이고, `mount -t cgroup2`로 다른 자리에도 붙인다. 붙인 프로세스의 cgroup 네임스페이스의 루트가 그 마운트의 루트다.
  - `cgroup.freeze`에 1을 쓰면 그 그룹과 아래 그룹의 프로세스가 멈춘다(`Process.frozen`). 멈춘 신호(`SIGSTOP`)를 받은 프로세스와 같은 자리에서 기다리되 부모에게 알리지 않고 `SIGCONT`로 풀리지 않는다. 얼어 있는 그룹으로 옮겨 온 프로세스도 멈추고, `SIGKILL`은 듣는다. `cgroup.kill`에 1을 쓰면 그 아래가 모두 `SIGKILL`로 끝난다.
  - 그룹이 쓸 수 있는 장치와 소켓이 갈 수 있는 주소는 `bpf`로 붙인 프로그램이 정한다([eBPF](#617-ebpf)). 문자·블록 장치를 열거나 `mknod`로 만들거나 `access`로 물을 때, 소켓을 만들거나 `bind`, `connect`, UDP `sendmsg`를 할 때 그 그룹과 위 그룹의 프로그램에 묻고, 하나라도 0을 돌려주면 `EPERM`이다. `BPF_PROG_ATTACH`(`ALLOW_OVERRIDE`, `ALLOW_MULTI`, `REPLACE`), `BPF_PROG_DETACH`, `BPF_PROG_QUERY`가 있다.
- 컨테이너 런타임: Alpine의 crun 1.17, runc 1.1.14, podman 5.2.5를 고치지 않고 돌린다. 이미지는 시험이 만든 두 층의 OCI 이미지이고(지운 파일, 가린 디렉터리, 바뀐 파일이 있다), 루트는 overlay다.
  - crun(`elf-root.test.ts`): root로는 위의 제어 그룹과 장치 프로그램까지 만든다. 일반 사용자로는 사용자 네임스페이스 안에서 돌고, 넘겨받은 그룹이 있으면 그 아래에 그룹을 만들어 제한과 `pause`, `resume`까지 된다. `run`(터미널 있는 것과 없는 것), `create`, `start`, `state`, `exec`, `pause`, `resume`, `update --pids-limit`, `kill`, `delete`가 된다. 컨테이너마다 세션 키링을 만든다.
  - runc(`elf-containers.test.ts`, `pnpm test:elf-root`에 들어 있다): root와 일반 사용자로 `run`이 된다.
  - podman(`pnpm test:elf-containers`, 몇 분이 걸려 CI에는 없다): `--network=none`으로 root와, `/etc/subuid`에 범위를 받은 사용자로 `pull`(디스크의 이미지), `run`, `run -d`, `exec`, `logs`, `diff`, `inspect`, `stop`, `rm`과 `COPY`, `RUN`, `CMD`가 있는 `build`가 된다. root의 컨테이너는 제어 그룹이 있어서 `--pids-limit`과 `pause`, `unpause`도 된다. 사용자에게는 systemd가 없으면 podman이 그룹을 만들지 않는다(Linux에서도 그렇다). 저장소는 커널의 overlay를 바로 쓰고(fuse-overlayfs가 없다), conmon과 `newuidmap`, `newgidmap`이 함께 돈다.
  - 이 셋이 커널에 더 바란 것: `openat2`의 해석 제한(`RESOLVE_BENEATH`, `RESOLVE_IN_ROOT` 등, `vfs::Scope`), 파일 능력, 스레드 하나의 마운트 네임스페이스, 첫 스레드가 아닌 스레드의 `execve`, `net.ipv4.ping_group_range`(podman이 쓴다).
  - podman의 네트워크. 설정을 바꾸지 않고 돈다. root는 기본 네트워크(netavark의 브리지)로 컨테이너끼리 주소로 통하고, `-p`로 연 포트에 기계와 다른 컨테이너에서 닿는다. 규칙은 기본값인 `iptables`가 만든다. `podman network create`로 만든 네트워크에서는 aardvark-dns가 컨테이너의 이름에 답한다. 일반 사용자는 기본값인 `pasta`로, 또는 `--network=slirp4netns`로 같은 일을 한다. Alpine 3.20의 pasta(2024_11_21)는 안쪽에서 먼저 보내기를 끝낸 연결에 같은 것을 거듭 보낸다. 커널이 아니라 pasta의 잘못이고 2025_03_20에서 고쳐졌다.
  - buildah 1.37(같은 시험): podman 없이 이미지에서 컨테이너를 만들어 `mount`로 고치고, `run`(네트워크 없이, 그리고 netavark의 브리지로), `commit`, 두 단계의 `build`, OCI 레이아웃으로 `push`가 된다.
  - Docker(`pnpm test:elf-containers`, `--only=docker`로 이것만): Alpine의 dockerd 26.1, containerd 1.7, docker CLI, buildx 0.14, compose 2.27을 고치지 않고, 설정 파일 없이 root로 돌린다. 저장소는 `overlay2`, 제어 그룹은 `cgroupfs`의 v2, 런타임은 runc다. 레지스트리에는 묻지 않고 `docker load`로 이미지를 넣는다. `run`(`--network none`과 기본 브리지), `exec`, `diff`, `ps`, `logs`, `inspect`, `pause`, `unpause`, `stop`, `rm`, `-p`로 연 포트(`docker-proxy`와 `iptables`), 옛 빌더와 BuildKit의 `build`, 이름으로 통하는 두 서비스의 `compose up`과 `down`이 된다.
  - Docker가 커널에 더 바란 것: 쓴 것이 공유 매핑에 보이는 파일([주소 공간](address-space.md) 9.2절), 0바이트로 끝나는 수를 받는 `/proc/<pid>/oom_score_adj`, 연결 추적을 읽고 지우는 netlink. 없어서 경고만 하고 넘어가는 것: `quotactl`, `br_netfilter`(`bridge-nf-call-iptables`), `cpuset`과 `io` 컨트롤러.
- 서비스 관리자:
  - OpenRC(`pnpm test:elf-root`): PID 네임스페이스의 1번인 busybox init이 런레벨을 차례로 올리고 syslog와 crond, 시험용 서비스를 띄운다. `rc-service`로 멈추고 다시 시작하고 `rc-status`로 본다. `poweroff`는 서비스를 내리고 네임스페이스를 끝낸다.
  - systemd(`pnpm test:elf-systemd`, 1분쯤 걸려 CI에는 없다): Debian 13의 systemd를 고치지 않고 네임스페이스와 제어 그룹이 있는 컨테이너의 1번으로 띄운다. `multi-user.target`에 이르고 실패한 유닛이 없다. journald, dbus, logind가 돈다. `systemctl`의 `status`, `start`, `stop`, `poweroff`, `DynamicUser=`와 `MemoryMax=`가 있는 서비스, 타이머, 소켓 활성화, `systemd-run`, `busctl`, `journalctl`을 시험한다. udevd는 컨테이너 이미지가 그러듯 가려 두었다. 기계의 init으로 네임스페이스 없이 띄우는 것, 사용자 세션(`systemd --user`), networkd와 resolved는 시험하지 않았다. `podman run --systemd=always`로도 뜬다(`pnpm test:elf-containers`): 실패한 유닛이 없고 `podman stop`에 0으로 끝난다. podman은 `CAP_SYS_ADMIN`을 주지 않으므로 `DynamicUser=`가 있는 유닛까지 뜨려면 `--cap-add SYS_ADMIN`이 있어야 한다. 없으면 systemd가 그 유닛만 실패로 둔다.
  - systemd가 커널에 더 바란 것: 보낸 쪽이 바뀌는 곳에서 끊기는 유닉스 스트림의 `SCM_CREDENTIALS`와 `SO_PASSPIDFD`, `NETLINK_KOBJECT_UEVENT`(네트워크 인터페이스의 사건만 있다), 제어 그룹의 확장 속성과 핸들, `boot_id`, securebits, 소켓과 파이프의 `fcntl` 잠금(`PrivateUsers=`와 `DynamicUser=`가 소켓을 잠근다), `pivot_root(".", ".")` 뒤의 `umount2(".")`, 여러 프로세스가 길이를 달리해 매핑하는 저널 파일([공유 메모리](shared-memory.md) 6절). `PR_SET_MDWE`는 `EINVAL`이고 systemd는 넘어간다.
- 이미지 파일 속 파일 시스템(`system-storage/src/ext/`, `system-storage/src/squash.rs`, `syscall/mount.rs`, `vfs/image.rs`): `mount -t ext2|ext3|ext4|squashfs`가 파일이나 loop 장치에 든 파일 시스템을 붙인다. loop 장치의 ext는 읽고 쓰며, squashfs와 파일을 바로 적은 마운트는 읽기 전용이다. ext의 범위는 다음과 같다.
  - 읽는 것은 슈퍼블록, 그룹 디스크립터(32바이트와 64비트용 64바이트), inode(128바이트와 그보다 큰 것의 나노초·생성 시각), 익스텐트 트리와 ext2의 직접·간접 블록 맵, 구멍, 디렉터리 항목(해시 트리 디렉터리도 항목을 차례로 읽는다), inode 안과 블록에 든 심볼릭 링크, 장치 번호, 확장 속성(inode 안과 블록)과 ACL이다. `metadata_csum`이 있으면 슈퍼블록, inode, 익스텐트 노드, 디렉터리, 확장 속성 블록의 체크섬을 검증한다. 그룹 디스크립터의 체크섬은 쓰기 시작할 때 본다.
  - 쓰는 것은 그 전부다. 블록과 inode 비트맵, 그룹과 슈퍼블록의 집계, 체크섬(crc32c와 옛 crc16), 지운 뒤에도 열려 있는 파일의 고아 목록까지 맞춘다. 쓴 이미지는 e2fsprogs 1.47의 `e2fsck -fn`이 고칠 것이 없다고 하고, 실제 Linux가 읽기·쓰기로 붙인다.
  - **저널에는 쓰지 않는다.** 저널은 빈 채로 두고, 마운트된 동안 슈퍼블록의 깨끗함 표시를 지운다. 이미지 파일에 쓰는 도중 탭이 닫히면 이미지는 깨끗하지 않은 상태로 남고 `fsck`가 고쳐야 한다. 재생할 것이 남은 저널(`needs_recovery`)의 이미지는 붙지 않는다(`EUCLEAN`). Linux는 재생한다. `-o ro,noload`로는 재생하지 않은 채 읽는다.
  - 바뀐 블록은 메모리에 있다가 `sync`, `fsync`, `syncfs`, 1초마다의 정리, 프로세스의 끝, 읽기 전용 재마운트, 언마운트에서 loop 장치의 파일로 간다. 파일에 쓰지 못하면(`ENOSPC`) 그 호출이 오류를 내고 바뀐 것은 다음에 다시 쓴다. 언마운트는 오류를 알리지 못한다.
  - Linux와 다른 점: 해시 트리 디렉터리에 이름을 넣으면 색인을 버리고 차례로 찾는 디렉터리로 만든다(ext4가 허락하는 모양이고 `e2fsck -D`가 색인을 다시 만든다). root 몫으로 남긴 블록은 `statfs`에만 보이고 다른 사용자가 써도 막지 않는다. `chattr`의 플래그는 이미지에 저장하고 새 파일이 디렉터리의 것을 물려받지만, 뜻이 있는 것은 `i`, `a`, `A`뿐이고 `e`(익스텐트)와 `j`는 바꾸지 못한다(`EOPNOTSUPP`). 디렉터리 하나는 64 MiB까지다.
  - 쓰기로 붙이지 않는 것은 `EROFS`다: 다중 마운트 보호(`mmp`), `ea_inode`, 쿼터, `project`, `verity`, `bigalloc`, 모르는 기능. 읽기 전용으로는 붙는다.
  - squashfs는 4.0 판만 읽는다: 슈퍼블록, inode 표, 디렉터리, 조각(fragment), 저장하지 않은 0 블록, id 표, 확장 속성, 장치와 파이프와 소켓. 압축은 gzip(`flate2`의 순수 Rust 구현인 `zlib-rs`), zstd(`ruzstd`), lz4(직접 쓴 블록 해독기)다. xz, lzma, lzo로 압축한 이미지는 `EINVAL`이다: 관리되는 작은 순수 Rust 해독기가 없다. 이미지는 아무나 만든 것일 수 있으므로 길이와 위치를 모두 확인하고, 잘못된 곳은 `EIO`나 없는 파일로 보인다.
  - 붙이지 않는 이미지는 `EINVAL`이다: 인라인 데이터, 암호화, 대소문자 무시 디렉터리, `meta_bg`, 압축. `ext2`로는 저널과 ext4 기능이 없는 이미지만, `ext3`으로는 저널이 있고 ext4 기능이 없는 이미지만 붙는다.
  - squashfs, 읽기 전용 loop 장치, 파일을 바로 적은 마운트를 쓰기용으로 붙이려 하면 `EACCES`라서 `mount`가 읽기 전용으로 다시 시도한다. ext의 `remount,rw`도 그렇다.
  - 한 장치의 파일 시스템은 하나다. 같은 장치를 다시 붙이면 같은 파일 시스템이 보이고, 읽기 전용 여부가 다르면 `EBUSY`다. 파일의 `st_dev`는 그 장치의 번호다.
  - 이미지 바이트는 붙일 때 한 번 읽어 메모리에 둔다. 붙인 뒤 원본 파일을 고쳐도 보이지 않고, 이미지 크기만큼 메모리를 쓴다.
  - 이미지는 아무나 만든 것일 수 있다. 바이트를 아무렇게나 망가뜨린 이미지에 읽고 쓰는 시험(`tests/ext_write.rs`)이 커널이 죽지 않음을 확인한다.
  - 한 파일의 다른 하드 링크 이름(`name_to_handle_at`가 쓰는 경로 복원은 찾아 들어간 이름 하나만 안다)은 읽지 않는다. FAT과 ISO 9660은 없다.
- overlayfs(`vfs/overlay.rs`, `syscall/overlay.rs`): `mount -t overlay`가 여러 디렉터리(층)를 하나로 보인다. 옛 `mount`와 새 마운트 API(`fsconfig`의 `lowerdir+`)를 모두 받는다. 기대하는 답은 Linux 7.2에서 같은 시험 프로그램을 돌려 얻었다.
  - 오버레이는 파일을 갖지 않는다. 찾아본 파일마다 어느 층의 어느 파일인지를 적은 노드만 두고, 읽고 쓰는 일은 그 층의 파일 시스템에 시킨다. 층마다 아무에게도 보이지 않는 마운트를 하나씩 쥐므로, 층이 있던 마운트를 떼어도 오버레이는 남는다. 아래층은 tmpfs, 저장되는 루트, ext와 squashfs 이미지, 다른 오버레이(두 겹까지)가 된다. `/proc` 같은 것은 층이 되지 못하고, 오버레이는 위층이 되지 못한다(`EINVAL`).
  - 아래층의 것을 바꾸기 전에 위층으로 옮겨 적는다(copy-up). 쓰기로 열 때, 모드·소유자·시각·확장 속성을 바꿀 때, 링크하거나 이름을 바꿀 때다. `workdir` 안의 `work`에서 만들고 `rename`으로 옮기므로 반만 적힌 파일은 보이지 않는다. 파일의 번호와 이미 열어 둔 디스크립터는 그대로이고, 그 디스크립터는 새 내용을 읽는다. 아래층의 하드 링크는 이름마다 따로 옮겨진다.
  - 오버레이에서 연 파일을 읽고 쓰고 닫으면 그 층의 파일을 보고 있는 inotify와 fanotify도 안다(Linux 6.5부터 그렇다). 층은 오버레이가 따로 쥔 마운트로 열리므로 `FAN_MARK_MOUNT`로는 보이지 않는다. 권한을 묻는 fanotify 이벤트는 층의 것을 보는 쪽에 묻지 않는다.
  - 지운 이름은 위층에 문자 장치 0:0(whiteout)으로, 아래를 가리는 디렉터리는 `trusted.overlay.opaque=y`로 남는다. Linux가 적는 것과 같아서 다른 도구가 만든 층을 그대로 읽는다. Linux처럼 whiteout은 일반 사용자도 `mknod`로 만들 수 있다. 오버레이 안에서는 만들 수 없다(`EPERM`).
  - 아래층에 있는 디렉터리의 이름을 바꾸면 `EXDEV`이고 `mv`가 복사로 넘어간다. `redirect_dir=on`이면 `trusted.overlay.redirect`를 적고 옮긴다.
  - 층이 모두 한 파일 시스템이면 `st_dev`는 오버레이의 것, `st_ino`는 층의 것이다. 여럿이면 디렉터리는 오버레이의 장치와 번호를, 파일은 층마다 다른 장치 번호와 층의 번호를 가진다. `xino=on`이면 번호의 윗자리에 파일 시스템을 적어 모두 오버레이의 장치로 보인다.
  - 받아서 따르는 옵션: `lowerdir`(`:`로 나누고 `\`로 가린다), `lowerdir+`, `upperdir`, `workdir`, `redirect_dir=on|off|follow|nofollow`, `xino=on|off|auto`, `userxattr`, `volatile`(과 `fsync=volatile`). `volatile`로 붙였던 `workdir`은 `work/incompat/volatile`이 남아 다시 붙지 않는다.
  - 받되 달라지는 것이 없는 옵션: `index=off`, `nfs_export=off`, `metacopy=off`, `verity=off`, `uuid=…`, `default_permissions`, `override_creds`. `datadir+`와 `::` 뒤의 데이터 전용 층은 받지만 보이지 않는다.
  - 거절하는 옵션(`EINVAL`): `index=on`, `nfs_export=on`, `metacopy=on`, `verity=on`, 모르는 것. 층에 `metacopy`로 적힌 파일이 있으면 빈 내용을 보이지 않고 여는 것을 `EPERM`으로 막는다. 핸들(`name_to_handle_at`)은 `EOPNOTSUPP`다.
  - 일반 사용자는 자기 사용자·마운트 네임스페이스에서 붙인다. `userxattr`이면 속성이 `user.overlay.*`이고 `redirect`는 따르지 않는다. `userxattr` 없이 붙이면 속성을 적지 못하므로, 가려야 하는 디렉터리를 만드는 것이 `EIO`다. 네임스페이스에 없는 소유자의 파일은 옮겨 적지 못한다(`EOVERFLOW`).
  - 확장 속성은 커널 메모리에만 있다. 저장되는 루트에 위층을 두면 whiteout은 다시 부팅해도 남지만 `opaque`와 `redirect`는 사라져, 지우고 다시 만든 디렉터리에 아래층의 것이 다시 보인다.
- FUSE(`vfs/fuse/`, `syscall/fuse.rs`): 게스트의 프로그램이 `/dev/fuse`(10, 229)로 파일을 내어 주는 파일 시스템이다. `mount -t fuse`, `fuse.<이름>`, `fuseblk`와 새 마운트 API로 붙인다. Alpine의 squashfuse, fuse2fs(libfuse 2), fuse-overlayfs, sshfs를 고치지 않고 돌린다(`elf-fuse.test.ts`). 기대하는 답은 같은 스크립트를 Linux에서 돌려 맞추었다.
  - 프로토콜은 7.31이고, 서버의 부버전은 12부터 받는다. `FUSE_INIT`에서는 실제로 하는 것만 제안한다: `ASYNC_READ`, `ATOMIC_O_TRUNC`, `BIG_WRITES`, `DONT_MASK`, splice 셋, `AUTO_INVAL_DATA`, `READDIRPLUS`와 그 자동, `NO_OPEN_SUPPORT`, `NO_OPENDIR_SUPPORT`, `PARALLEL_DIROPS`, `ABORT_ERROR`, `MAX_PAGES`. 쓰기 되쓰기(writeback), POSIX ACL, 잠금(`FUSE_GETLK`), `FUSE_IOCTL`, `FUSE_POLL`, `FUSE_BMAP`, `copy_file_range`, `EXPORT_SUPPORT`는 제안하지 않는다. 잠금은 커널이 스스로 하고, `ioctl`은 `ENOTTY`, `name_to_handle_at`은 `EOPNOTSUPP`이다.
  - 답을 기다리는 호출은 커널을 붙잡지 않는다. 호출은 물은 것과 받은 답의 기록(`call.rs`의 `Log`)을 갖고 잠들고, 답이 오면 처음부터 다시 돌면서 기록에 있는 답은 다시 묻지 않는다. 그래서 경로 해석이나 `execve`처럼 여러 번 묻는 호출도 다른 파일 시스템의 코드를 그대로 쓴다. 답이 바꾸는 상태(알게 된 이름, 열린 핸들)는 처음 받을 때 한 번만 적용한다.
  - 시그널이 오면 서버가 읽은 요청에 `FUSE_INTERRUPT`를 보내고 계속 기다린다. 서버가 `EINTR`로 답하면 호출도 그렇게 끝난다. 죽는 호출자는 바로 떠난다(Linux는 서버가 읽은 요청의 답을 기다린다). 그 뒤에 온 답이 만든 것은 되돌린다: 알려 준 번호는 `FORGET`으로, 연 파일은 `RELEASE`로 돌려준다.
  - 붙인 사람과 그 사람의 프로세스만 본다(`EACCES`). `allow_other`면 붙인 사용자 네임스페이스와 그 아래의 누구나 본다. `default_permissions`면 커널이 권한 비트를 보고, 아니면 서버가 정한다. `access`와 `chdir`은 `FUSE_ACCESS`로 묻는다. 서버는 붙인 네임스페이스의 uid, gid, pid를 받는다.
  - 사용자 네임스페이스의 root도 붙일 수 있고, 그 마운트는 늘 `nodev`다. `fuseblk`는 부팅 네임스페이스의 권한과 블록 장치가 있어야 한다. 일반 사용자는 setuid인 `fusermount3`로 붙이고 뗀다. `/etc/fuse.conf`는 그 프로그램만 읽는다.
  - 장치를 쥔 마지막 디스크립터가 닫히면 기다리던 호출은 `ECONNABORTED`, 그 뒤의 호출은 `ENOTCONN`이다. `umount -f`도 연결을 끊는다. 길이가 틀린 답, 묻지 않은 번호의 답, 종류가 바뀐 파일, 끝없이 답하지 않는 서버는 그 파일을 쓰는 호출에만 탈이 된다. `tests/fuse.rs`가 연산마다 잘못된 답과 군데군데 깨진 답을 준다.
  - 알림은 `INVAL_INODE`, `INVAL_ENTRY`, `DELETE`를 받고 나머지는 `EINVAL`이다. 읽은 것은 파일마다 마지막 창(128 KiB) 하나만 간직하고, 쓰기는 모두 바로 서버로 간다. 매핑은 다른 파일과 같은 길로 읽고 쓰며, `FOPEN_DIRECT_IO`인 파일의 공유 매핑은 `ENODEV`다.
  - `/sys/fs/fuse/connections`(fusectl)는 없다. 커널의 overlay는 FUSE의 디렉터리를 층으로 받지 않는다(`EINVAL`).
  - 서버가 `splice`로 답하면 실행기가 파이프의 것을 읽어 한 번에 쓴다. Linux에서 `vmsplice`로 넣은 머리말은 여전히 서버의 메모리여서, libfuse는 파일이 먼저 끝나면 그 길이를 나중에 고친다. 여기서는 복사이므로 머리말의 길이가 실제보다 크면 실행기가 고쳐 쓴다.
- loop 장치(`vfs/loopdev.rs`, `syscall/loopdev.rs`): `/dev/loop0`~`/dev/loop7`은 블록 장치(7, N)이고 `/dev/loop-control`(10, 237)이 빈 장치 번호를 알려 준다. 둘 다 root만 연다.
  - `LOOP_CTL_GET_FREE`, `LOOP_SET_FD`, `LOOP_CLR_FD`, `LOOP_SET_STATUS64`, `LOOP_GET_STATUS64`, `LOOP_CONFIGURE`, `LOOP_SET_CAPACITY`, `LOOP_SET_BLOCK_SIZE`, `LOOP_CHANGE_FD`(읽기 전용 장치의 파일을 크기가 같은 다른 파일로 바꾼다)와 블록 장치의 `BLKGETSIZE64`, `BLKGETSIZE`, `BLKSSZGET`, `BLKPBSZGET`, `BLKBSZGET`, `BLKBSZSET`, `BLKIOMIN`, `BLKIOOPT`, `BLKALIGNOFF`, `BLKROTATIONAL`, `BLKROGET`, `BLKROSET`, `BLKRAGET`, `BLKRASET`(적어 둘 뿐이다), `BLKFLSBUF`, `BLKDISCARD`, `BLKZEROOUT`, `BLKDISCARDZEROES`를 받는다. `LOOP_SET_DIRECT_IO`는 `EINVAL`이다(돌아갈 캐시가 없다). 파티션은 없다.
  - 장치는 파일의 `lo_offset`부터 `lo_sizelimit`까지를 보여 준다. 장치에 쓴 것은 바로 파일로 가고, 장치의 끝에서 쓰면 `ENOSPC`다. `BLKDISCARD`와 `BLKZEROOUT`은 파일에 구멍을 낸다. 파일이나 장치를 읽기 전용으로 열었거나, 요청이 그렇게 말하거나, 파일을 FUSE 서버가 가진 것이면 장치는 읽기 전용이고 쓰기는 `EPERM`이다.
  - 마운트된 장치에는 쓰지 못한다(`EBUSY`). Linux는 허락하지만 파일 시스템이 모르는 사이에 바뀐다. `O_EXCL`로 여는 것도 `EBUSY`이고, 마운트된 장치의 시작 위치와 크기는 바꾸지 못한다(`EBUSY`). 읽으면 그때까지 쓴 것이 보인다.
  - `/sys/block/loopN`에 `dev`, `size`, `ro`, `removable`, `loop/`(`backing_file`, `offset`, `sizelimit`, `autoclear`, `dio`, `partscan`), `queue/`의 크기들, 쓴 양을 세는 `stat`이 있다. `LO_FLAGS_PARTSCAN`은 보일 뿐이다. util-linux의 `lsblk`, `blkid`, `losetup`이 이것으로 장치를 늘어놓는다.
  - `LOOP_CLR_FD`는 장치를 연 다른 파일이나 마운트가 있으면 Linux처럼 자동 해제만 표시한다. 자동 해제가 켜진 장치는 마지막 마운트가 떨어지고 마지막 디스크립터가 닫힐 때 파일을 놓는다.
  - `mknod`는 이제 root에게 블록 장치 노드도 만들어 준다. 드라이버가 없는 번호를 열면 `ENXIO`다.
- fanotify(`file/fanotify.rs`, `vfs/fanwatch.rs`, `syscall/fanotify.rs`): 그룹은 파일을 두 가지로 알린다. 핸들로 알리는 그룹(`FAN_REPORT_FID`, `FAN_REPORT_DIR_FID`, `FAN_REPORT_NAME`)의 사건에는 디스크립터가 없고(`FAN_NOFD`) `fanotify_event_info_fid` 레코드가 뒤따른다. 핸들은 `name_to_handle_at`이 주는 것과 같다. 나머지 그룹은 파일의 디스크립터를 받는다.
  - 권한 없는 사용자도 핸들로 알리는 그룹을 만들고 파일과 디렉터리에 마크를 건다(Linux 5.13부터와 같다). 남이 한 일의 pid는 0으로 온다. 디스크립터를 받는 그룹, 마운트 마크와 파일시스템 마크(`FAN_MARK_MOUNT`, `FAN_MARK_FILESYSTEM`), `FAN_REPORT_TID`, `FAN_REPORT_PIDFD`, `FAN_UNLIMITED_QUEUE`는 `CAP_SYS_ADMIN`이 있어야 한다.
  - 사건이 누구에게 가는지는 Linux `fanotify_group_event_mask`를 따른다. 그룹마다 사건 하나가 가고, 파일의 마크, 디렉터리의 마크(`FAN_EVENT_ON_CHILD`), 마운트와 파일시스템의 마크가 청한 비트를 합친 뒤 무시 마스크의 비트를 뺀다. 디렉터리가 대상인 사건은 `FAN_ONDIR`이 있는 마크에만 간다. 항목이 생기고 없어지고 옮겨지는 사건은 디렉터리의 사건이다.
  - 레코드는 `fanotify_alloc_event`를 따른다. `FAN_REPORT_FID`만 있으면 대상의 핸들 하나다(항목 사건은 디렉터리의 핸들). 이름을 알리는 그룹은 디렉터리의 핸들과 이름을 받고, 파일에 일어난 사건이면 파일의 핸들이 더 붙는다. 디렉터리 자신에 일어난 사건의 이름은 `.`이다.
  - 큐에 있는 사건과 대상과 프로세스가 같으면 마스크를 합친다. 큐가 차면(16384) `FAN_Q_OVERFLOW` 하나를 넣는다.
  - 디스크립터를 받는 그룹의 사건은 읽힐 때까지 파일을 붙들고 있다. 그동안 이름이 지워져도 파일은 남고 마운트는 떨어지지 않는다(`EBUSY`). 디스크립터는 읽을 때 `event_f_flags`로 연다. 열 수 없으면(읽기 전용 마운트의 파일을 쓰기로 열 때의 `EROFS` 따위) 사건은 없어지고 `read`가 그 오류를 낸다. 그렇게 연 파일에 하는 일은 fanotify에도 inotify에도 사건이 아니다.
  - 열린 파일에 일어난 일(열기, 읽기, 쓰기, 닫기)만 경로가 있다. `truncate`, `O_TRUNC`, `utimensat`, 속성 바꾸기, 항목이 생기고 없어지는 일은 파일이나 디렉터리에 일어난 일이고 경로가 없다. 디스크립터를 받는 그룹과 마운트 마크는 경로가 있는 사건만 받고, 다른 사건을 청하면 `EINVAL`이다. 마운트 마크는 그 마운트로 연 파일의 사건만 받는다. bind 마운트의 저쪽으로 연 것은 오지 않는다.
  - 허가 사건(`FAN_OPEN_PERM`, `FAN_ACCESS_PERM`, `FAN_OPEN_EXEC_PERM`)은 물음이다. `FAN_CLASS_CONTENT`나 `FAN_CLASS_PRE_CONTENT`인 그룹만 청하고(`EINVAL`) `/proc`과 `/sys`의 파일에는 걸지 못한다(`EINVAL`). 파일을 열거나 읽거나 실행하려는 호출은 그룹이 `struct fanotify_response`를 쓸 때까지 기다린다(`Vfs::permit`, `WaitKey::Answer`). `FAN_DENY`면 `EPERM`이다. 그룹이 여럿이면 `FAN_CLASS_PRE_CONTENT`부터 차례로 묻고 하나라도 거절하면 거기서 끝난다. 기다리는 호출은 시그널 처리기가 끊지 못하고 `SIGKILL`만 끝낸다. 죽은 쪽의 물음은 읽히지 않는다. 그룹이 닫히면 기다리던 것은 모두 허락된다.
  - 기다린 호출은 처음부터 다시 돈다. 답을 받은 물음은 호출의 상태(`Permits`)에 적어 두어 다시 묻지 않고, 그 호출이 만든 파일도 적어 두어 `O_EXCL`과 권한 0으로 만든 파일을 다시 찾았을 때 제 것으로 안다. `read`, `readv`, `pread64`, `preadv`, `getdents64`가 읽기를 묻고, 실행기가 이것들로 하는 `sendfile`, `splice`, `copy_file_range`와 io_uring의 읽기도 같다.
  - `execve`는 실행 파일마다 `FAN_OPEN_EXEC_PERM`과 `FAN_OPEN_PERM`을 묻는다. 스크립트면 스크립트와 해석기에 모두 묻는다. `FAN_OPEN_EXEC`는 실행기가 프로그램의 파일을 열 때(`nuriteo_program`) `FAN_OPEN`과 함께 간다. Linux와 다른 점으로, 동적 링커(`ld.so`)는 실행기가 보통 파일로 열어 `FAN_OPEN`만 가고, 매핑한 파일을 실행기가 읽어 들이는 것은 읽기로 잡힌다.
  - 무시 마스크(`FAN_MARK_IGNORED_MASK`)는 파일이 쓰이면 지워진다. 그 쓰기를 전하는 마크 모두가 그렇고 마운트와 파일시스템의 마크도 그렇다. `FAN_MARK_IGNORED_SURV_MODIFY`면 남는다.
  - `FAN_REPORT_PIDFD`면 사건마다 그 프로세스의 pidfd가 레코드로 붙는다. 이미 거둔 프로세스거나 읽는 쪽의 pid 이름공간에 없으면 `FAN_NOPIDFD`다.
  - 없는 것과 그 오류: `FAN_REPORT_TARGET_FID`, `FAN_REPORT_FD_ERROR`, `FAN_ENABLE_AUDIT`, `FAN_REPORT_PIDFD`와 `FAN_REPORT_TID`를 함께 주는 것은 `fanotify_init`의 `EINVAL`이다. `FAN_RENAME`, `FAN_FS_ERROR`, `FAN_PRE_ACCESS`, `FAN_MARK_IGNORE`, `FAN_MARK_EVICTABLE`은 `fanotify_mark`의 `EINVAL`이다. `O_TMPFILE`로 만든 파일을 여는 것은 묻지 않는다.
  - 사용자마다 그룹과 마크의 수에 제한이 있다(`/proc/sys/fs/fanotify`의 `max_user_groups` 128개, `max_user_marks` 1048576개, 줄의 길이 `max_queued_events` 16384개). 넘으면 `EMFILE`과 `ENOSPC`다. 사용자 네임스페이스는 `/proc/sys/user/max_fanotify_groups`와 `max_fanotify_marks`로 더 줄일 수 있고 늘리지는 못한다: 만든 사용자의 몫에서도 함께 센다. inotify의 `max_inotify_instances`, `max_inotify_watches`와 네임스페이스의 수(`max_*_namespaces`)도 그렇다(`task/userns.rs`의 `Charge`).
- 바뀐 것을 알리는 `/proc`의 파일(`file/bell.rs`): `mounts`와 `mountinfo`는 그 네임스페이스의 마운트가 바뀌면, `/proc/sys/kernel/hostname`과 `domainname`은 이름이 바뀌면 `POLLPRI`와 `POLLERR`를 한 번 낸다. systemd와 podman이 마운트를 이렇게 본다. 이런 파일은 처음부터 다시 읽으면 지금의 내용을 준다.
- `/proc/<pid>/fdinfo/<fd>`(`vfs/fdinfo.rs`): `pos`, `flags`, `mnt_id`, `ino`와 inotify와 fanotify의 마크, eventfd의 값, signalfd의 마스크, pidfd의 pid를 보인다. 그 프로세스를 들여다볼 수 있는 쪽만 연다. 잠금, epoll이 보는 파일, timerfd의 설정은 아직 보이지 않는다.
- 파일 핸들(`name_to_handle_at`, `open_by_handle_at`, `syscall/handle.rs`): 핸들은 저장되는 파일시스템의 inode를 번호로 가리킨다. 저장소는 번호를 다시 쓰지 않으므로 generation이 필요 없다. 형식은 `FILEID_INO64_GEN`(0x81)의 12바이트다. 이름을 바꾸거나 다른 이름(하드 링크)으로 불러도 핸들은 같다. 마운트 id는 `statx`의 `stx_mnt_id`와 같은 값이다. `/proc`, `/sys`, 파이프와 소켓은 `EOPNOTSUPP`다. `AT_HANDLE_FID`를 주면 열 수는 없고 견줄 수만 있는 핸들을 `/proc`에도 준다. `open_by_handle_at`은 `CAP_DAC_READ_SEARCH`가 있어야 하고(없으면 `EPERM`), 핸들의 파일을 `mount_fd`가 있는 파일시스템에서 찾는다. 다른 형식이거나 파일이 없어졌으면 `ESTALE`이다. 이름이 모두 지워져도 열려 있는 동안에는 열린다(Linux의 tmpfs와 같고 ext4와 다르다). 프로그램의 `struct file_handle`을 채우고 짧을 때 `EOVERFLOW`를 내는 일은 riscv64 실행기가 한다.
- Landlock: 스레드가 자기 파일 접근에 거는 제한이다(`task/landlock.rs`, `syscall/landlock.rs`). ABI 3까지, 곧 파일 접근 권한 열다섯 가지(`REFER`와 `TRUNCATE` 포함)를 말한다. 네트워크 규칙, 장치 `ioctl` 권한, scope는 없다.
  - `landlock_create_ruleset`은 다룰 접근을 적은 ruleset 디스크립터를 만든다. `landlock_add_rule`은 디스크립터가 가리키는 파일이나 디렉터리와 그 아래에 접근을 허락하는 규칙을 더한다. `landlock_restrict_self`는 ruleset을 호출한 스레드의 도메인에 한 겹으로 얹는다. `no_new_privs`나 `CAP_SYS_ADMIN`이 있어야 하고(`EPERM`), 열여섯 겹까지다(`E2BIG`). 도메인은 스레드가 만드는 스레드와 프로세스가 물려받고 `execve`를 넘어 남으며, 풀 수 없다.
  - 판정은 겹마다 한다. 겹이 다루는 접근은 파일 자신이나 그 위 디렉터리 어딘가의 규칙이 허락해야 하고, 모든 겹이 허락해야 접근이 된다. 다루지 않는 접근은 그 겹이 막지 않는다. 위로 올라갈 때는 마운트 지점을 넘어 올라간다. 파일은 이름으로 찾은 디렉터리에 있는 것으로 본다(`Walker::locate`). 심볼릭 링크는 따라간 끝의 자리로 본다.
  - 묻는 곳은 Linux의 훅과 같다. 열 때 읽기·쓰기·목록·`O_TRUNC`, 실행할 때 `EXECUTE`, 만들 때(`open(O_CREAT)`, `mkdir`, `mknod`, `symlink`, 유닉스 소켓 `bind`) 부모 디렉터리의 `MAKE_*`, 지울 때 `REMOVE_*`를 묻는다. 막히면 `EACCES`다. `O_PATH`, `stat`, `chdir`, `chmod` 같은 것은 묻지 않는다. 파이프나 소켓처럼 계층에 없는 파일도 묻지 않는다.
  - 다른 디렉터리로 옮기거나 링크하는 것은 두 디렉터리 모두에 `REFER`가 있어야 한다. `REFER`는 다루지 않는 겹도 막는다. 옮긴 자리에서 어느 겹이 원래 자리보다 더 많이 허락하게 되어도 안 된다. 이 둘은 `EXDEV`이고, 만들기나 지우기 권한이 없으면 `EACCES`가 먼저다.
  - 이미 연 디스크립터는 하던 일을 계속한다. `ftruncate`만은 열 때 `TRUNCATE`가 막혀 있었으면 그 디스크립터로도 막힌다.
  - Linux와 다른 점: riscv64 실행기는 `truncate(path)`를 열고 `ftruncate`하는 것으로 하므로 `TRUNCATE`에 더해 `WRITE_FILE`도 묻게 된다. 규칙이 가리킨 파일이 지워져도 Linux는 inode를 붙들지만 여기서는 붙들지 않는다. 지워진 파일의 규칙은 아무것도 허락하지 않게 된다.
- `perf_event_open`: 스레드가 무엇을 얼마나 했는지 세고 표본을 뽑는다(`file/perf.rs`, `task/perf.rs`, `syscall/perf.rs`, 실행기의 `elf/perf.ts`). 고치지 않은 Alpine의 `perf`로 `perf stat`, `perf record`, `perf report`가 된다(`elf-root.test.ts`).
  - 소프트웨어 이벤트: `CPU_CLOCK`과 `TASK_CLOCK`은 스레드가 돈 시간(ns), `CONTEXT_SWITCHES`는 스레드가 멈춰 기다린 횟수다. 페이지 폴트와 이주, 정렬 폴트는 여기서 일어나지 않으므로 0에 머문다. `BPF_OUTPUT`은 `ENOENT`다.
  - 하드웨어 이벤트: `INSTRUCTIONS`는 에뮬레이터가 돌린 명령 수다. 에뮬레이터가 시간 조각을 나누려고 이미 세던 수를 시스템 콜과 조각 끝에 채널에 적을 뿐이라 접근이나 명령마다 드는 비용은 없다. `CPU_CYCLES`는 같은 수다(`rdcycle`과 같다). 클록 수를 아는 프로세서가 없어 명령 하나를 한 클록으로 친 것이다. 캐시, 분기, 추적점, 중단점, raw 이벤트는 그것이 없는 기계처럼 `ENOENT`다. 카운터가 모자라는 일이 없어 번갈아 세지 않는다.
  - 그룹, 모든 읽기 형식, `inherit`, `enable_on_exec`, 프로세서별 이벤트, `PERF_FLAG_FD_OUTPUT`, `PR_TASK_PERF_EVENTS_ENABLE`과 `DISABLE`이 된다. 모든 프로세스(pid -1)는 `CAP_PERFMON`이 있거나 `perf_event_paranoid`가 1보다 작아야 한다. 커널을 세려면 2보다 작아야 한다(`EACCES`). `PERF_FLAG_PID_CGROUP`은 `EOPNOTSUPP`다.
  - 표본: 두 시계와 명령 수가 `mmap`한 고리에 `PERF_RECORD_SAMPLE`을 적는다. 커널은 프로그램의 메모리를 보지 않으므로 기록을 모아 두고 실행기가 고리에 옮긴다. 간격은 10µs나 명령 10000개보다 촘촘하지 않다. 시계의 표본 하나는 Linux처럼 늘 한 주기를 뜻한다. 워커가 한참 멈췄다 돌아와 여러 주기가 지나 있어도 표본은 하나이고, 지나간 주기의 몫을 그 자리에 몰아주지 않는다. 표본에는 IP, TID, TIME, ADDR, READ, CALLCHAIN, ID, CPU, PERIOD, STREAM_ID, IDENTIFIER가 담기고 `MMAP`, `MMAP2`, `COMM`, `FORK`, `EXIT` 기록이 따라간다. 레지스터, 스택, 분기 기록은 `EOPNOTSUPP`다. 실행기가 명령 몇 개를 묶어 번역하므로 IP는 묶음의 경계에 놓인다.
  - 호출 사슬(`perf record -g`): 실행기가 riscv64 Linux와 같은 방법으로 프레임 포인터(`s0`)를 따라가고 커널은 받은 주소를 기록에 넣는다. 프로그램의 메모리에는 무엇이든 있을 수 있으므로 정렬되지 않았거나 읽을 수 없는 주소에서 멈추고, 페이지를 들여오지 않으며, `sample_max_stack`(비우면 `perf_event_max_stack`의 127, 넘으면 `EOVERFLOW`)보다 길게 따라가지 않는다. `-fno-omit-frame-pointer` 없이 만든 프로그램의 사슬은 Linux에서처럼 짧거나 틀린다. 그런 프로그램에 쓰는 `--call-graph dwarf`는 스택을 통째로 담아야 해서 없다.

### 6.11 System V IPC

메시지 큐(`msgget`, `msgsnd`, `msgrcv`, `msgctl`), 세마포어 집합(`semget`, `semop`, `semtimedop`, `semctl`), 공유 메모리 세그먼트(`shmget`, `shmat`, `shmdt`, `shmctl`)는 커널의 객체다(`syscall/ipc.rs`). 키나 id로 찾고, 파일처럼 주인과 모드가 있다. 주인, 만든 사용자, 그룹, 그 밖의 순서로 읽기와 쓰기 비트를 보고 root는 모두 통과한다.

기다림은 다른 호출과 같다. 큐가 찼거나, 찾는 종류의 메시지가 없거나, 세마포어가 모자라면 호출은 객체의 대기 키(`WaitKey::Ipc`)에 걸리고, 객체가 바뀔 때마다 처음부터 다시 돈다. `semop`의 연산들은 모두 될 때만 한꺼번에 일어난다. 객체를 지우면 기다리던 호출이 `EIDRM`으로 끝난다. `SEM_UNDO`로 한 연산은 프로세스가 끝날 때 되돌린다.

공유 메모리 세그먼트는 `/dev/shm`의 파일 시스템에 만든 이름 없는 파일이다. 커널은 메모리를 매핑하지 않으므로 `shmat`은 붙은 수를 세고 그 파일의 디스크립터를 돌려주며, 실행기가 공유 파일 매핑과 같은 방법으로 매핑한다(`elf/shared.ts`). 같은 세그먼트에 붙은 프로세스들은 같은 페이지를 받아 서로의 변경을 바로 본다([공유 메모리](shared-memory.md)). 공유 창 밖의 주소를 주고 붙인 세그먼트는 프로세스 자신의 사본이고, 그때는 `shmdt`, `msync`, 종료로 파일에 써진 뒤에야 다른 프로세스가 본다. `IPC_RMID`로 지운 세그먼트는 마지막으로 붙은 프로세스가 떼거나 끝날 때 사라진다.

프레임은 리눅스의 인자와 조금 다르다. 메시지의 종류와 본문을 따로 받고(리눅스는 `long` 뒤에 본문이 붙은 한 덩이다), `msgctl`, `semctl`, `shmctl`은 읽을 것과 쓸 것을 다른 인자로 받는다. `shmat`은 주소 대신 디스크립터를 돌려주고 `shmdt`는 주소 대신 id를 받는다. ELF 실행기가 리눅스의 모양에서 옮긴다.

리눅스와 다른 점: 세마포어 집합은 256개까지다. `MSG_COPY`가 없다. `IPC_INFO`, `MSG_INFO`, `SEM_INFO`, `SHM_INFO`는 한도와 쓰고 있는 양을 알리고, `MSG_STAT`, `SEM_STAT`, `SHM_STAT`(과 `_ANY`)는 색인으로 객체를 읽는데 여기서는 색인이 곧 id다. `ipcs`가 이 명령들로 목록을 만든다. 객체는 만든 스레드의 IPC 네임스페이스에 있다(아래 네임스페이스). 주소를 주고 붙인 공유 메모리 세그먼트는 프로세스 사이에서 바로 보이지 않는다. POSIX 메시지 큐는 `syscall/mqueue.rs`에 있다.

### 6.12 POSIX 메시지 큐

`mq_open`, `mq_unlink`, `mq_timedsend`, `mq_timedreceive`, `mq_notify`, `mq_getsetattr`이 있다(`syscall/mqueue.rs`, `file/mqueue.rs`).

- 큐는 이름으로 찾고(`vfs.mqueues`), 이름이 지워진 뒤에도 열린 디스크립터가 닫힐 때까지 남는다. 이름은 파일이 아니다. `/dev/mqueue`는 없다.
- 메시지는 우선순위가 높은 것부터, 같으면 오래된 것부터 나온다. 우선순위는 32767까지다.
- 기본은 메시지 10개, 8192바이트이고 `CAP_SYS_RESOURCE`가 없으면 그것이 상한이다(Linux의 `msg_max`, `msgsize_max`). 있으면 65536개, 16 MiB까지다. `RLIMIT_MSGQUEUE`는 세지 않는다.
- 권한은 큐의 모드와 소유자로 본다. 지우는 것은 소유자만 한다.
- 가득 찬 큐에 보내거나 빈 큐에서 받으면 기다린다. 시한은 벽시계의 절대 시각이고 처음 기다릴 때 단조 시계의 시한으로 바꾼다. `O_NONBLOCK`이면 `EAGAIN`이다.
- 디스크립터는 `poll`과 `epoll`로 기다릴 수 있고 `exec`에서 닫힌다.
- `mq_notify`: 한 프로세스가 등록해, 빈 큐에 메시지가 오고 받으려고 기다리는 태스크가 없을 때 한 번 신호(`SI_MESGQ`, 등록한 값)를 받는다. `SIGEV_NONE`은 등록만 한다. `SIGEV_THREAD`는 C 라이브러리가 준 netlink 소켓에 쿠키를 보내 알리고, 스레드는 라이브러리가 만든다. 등록한 프로세스가 끝나면 등록이 없는 것으로 본다. 디스크립터를 닫는 것만으로는 등록이 풀리지 않는다.

### 6.13 Linux AIO

`io_setup`, `io_destroy`, `io_submit`, `io_getevents`, `io_cancel`이 있다(`syscall/aio.rs`, ELF 호스트의 `ioSubmit`).

- 컨텍스트는 프로세스의 완료 사건 큐다. 스레드가 함께 쓰고, `fork`의 자식은 갖지 않으며, `execve`에서 사라진다.
- 연산은 제출할 때 끝난다. 호스트가 `io_submit`에서 연산마다 보통의 호출(`pread64`, `pwrite64`, `fsync`, `fdatasync`)을 하고 끝난 사건을 커널에 넘긴다. 프로그램에게는 빨리 끝난 I/O로 보인다. 버퍼를 거치는 파일에서 Linux도 그렇게 한다. 위치가 없는 파일(파이프, 소켓)은 `read`와 `write`로 하므로 제출이 기다릴 수 있다.
- 연산은 `PREAD`, `PWRITE`, `FSYNC`, `FDSYNC`, `NOOP`, `PREADV`, `PWRITEV`다. `POLL`은 `EINVAL`이다. 열리지 않은 디스크립터와 없는 연산은 호출의 오류이고, 연산이 낸 오류는 사건의 결과다.
- `IOCB_FLAG_RESFD`가 있으면 끝날 때 그 eventfd에 1을 더한다.
- 컨텍스트의 id는 호스트가 매핑한 0으로 찬 쪽의 주소다. Linux의 id도 주소이고 libaio가 거기서 사건 고리를 찾는다. 고리가 없으니 libaio는 호출로 넘어온다.
- `io_getevents`는 최소 개수가 찰 때까지 또는 시한(상대 시간)까지 기다린다. 기다리는 중에 컨텍스트가 없어지면 `EINVAL`이다.
- `io_cancel`은 진행 중인 연산이 없으므로 늘 `EINVAL`이다. `io_pgetevents`는 없다.

### 6.14 io_uring

`io_uring_setup`, `io_uring_enter`, `io_uring_register`가 있다(`file/uring.rs`, `syscall/uring.rs`, `kernel.rs`의 `ring_*`, ELF 호스트의 `ioUringEnter`).

Linux에서는 프로그램과 커널이 메모리의 고리 둘을 함께 본다. 여기서는 커널이 프로그램의 메모리를 보지 못하므로 고리는 프로그램의 메모리에만 있고, 호스트가 `io_uring_enter` 안에서 고리와 커널 사이를 나른다.

- 호스트는 `io_uring_setup`에서 고리와 제출 항목의 메모리를 잡고 배치를 정해 `io_uring_params`로 알린다(`IORING_FEAT_SINGLE_MMAP`). 커널은 그 주소와 크기를 기억해 두고, 디스크립터를 쓰는 스레드의 호스트가 물어 간다. 그 디스크립터의 `mmap`은 이미 있는 메모리의 주소를 돌려준다.
- 제출 항목 하나는 같은 일을 하는 보통의 시스템 콜이다. 호스트가 항목의 필드를 그 호출의 인자로 놓고 프레임을 만들어 커널에 넘긴다(`ElfHost.plan`이 호출 처리기를 돌려, 커널에 보낼 호출을 보내지 않고 받아 낸다). 커널은 프레임을 그 태스크의 호출로 돌리되 결과를 호스트가 아니라 고리에 쌓는다. 기다려야 하는 연산은 자기 자리(`Slot::Op`)에 주차된 호출이고, 보통의 호출을 깨우는 것이 그것도 깨운다. 그래서 읽기·쓰기·`accept`·`poll`·시간 제한이 기다리는 방식은 보통의 호출과 같은 코드다. 시그널은 연산을 끊지 않는다.
- 연산은 `splice`, futex, `EPOLL_WAIT`, 묶음(`RECVSEND_BUNDLE`)을 뺀 나머지이고 `IORING_REGISTER_PROBE`가 그 목록을 알린다. `URING_CMD`는 소켓의 것(`SIOCINQ`, `SIOCOUTQ`, `GETSOCKOPT`, `SETSOCKOPT`)만 있다. `SEND_ZC`는 바이트를 복사하고, 보냈다는 완료와 버퍼가 비었다는 완료를 Linux처럼 따로 낸다. `REPORT_USAGE`를 주면 복사했다고 알린다.
- 위치가 있는 읽기와 쓰기가 위치 없는 파일(파이프, 소켓)에서 `ESPIPE`이면 커널이 위치 없는 호출로 다시 한다. Linux의 io_uring도 그런 파일에서는 위치를 보지 않는다.
- `IOSQE_IO_LINK`로 이어진 항목은 앞의 것이 성공해야 시작하고, 앞의 것이 실패하거나 덜 읽으면 `ECANCELED`로 끝난다. `IOSQE_IO_HARDLINK`는 앞의 결과를 보지 않는다. `LINK_TIMEOUT`은 앞의 연산과 함께 시작해 시간이 차면 그것을 끊는다. 사슬의 항목은 호스트가 한꺼번에 프레임으로 만들므로, 앞의 것이 읽은 바이트를 뒤의 것이 쓰는 자리는 호스트가 표시해 두고(`Patch`) 커널이 이어 준다. `IOSQE_IO_DRAIN`은 앞의 것이 모두 끝나야 시작하고, 계속되는 연산이 있으면 그것도 기다린다. `IOSQE_CQE_SKIP_SUCCESS`는 성공한 항목의 완료를 만들지 않는다.
- **등록한 파일**은 고리가 연 파일을 직접 들고 있는 것이다. 디스크립터를 닫아도 남고, 태그가 있으면 놓을 때 완료로 알린다. 디스크립터를 만드는 연산은 결과를 그 자리에 바로 넣을 수 있고(`file_index`), `FIXED_FD_INSTALL`이 디스크립터로 꺼낸다. **등록한 버퍼**는 주소와 길이만 커널이 기억하고, 그 안의 주소인지 호스트가 검사한다.
- **계속되는 연산**(`ACCEPT`, `RECV`, `RECVMSG`, `READ`, `POLL_ADD`, `TIMEOUT`의 multishot)은 완료마다 `IORING_CQE_F_MORE`를 달고 다시 기다린다. 완료 고리가 차면 끝난다. 버퍼는 연산이 끝날 때 그룹에서 하나를 고른다. 버퍼의 고리는 프로그램의 메모리에 있어서 커널이 보지 못하므로, 호스트가 `io_uring_enter` 때마다 늘어난 것을 커널에 알린다(`FEED`). 커널이 모르는 사이에 버퍼가 떨어진 연산은 그때까지 기다렸다가 정말 없으면 `ENOBUFS`다.
- `ASYNC_CANCEL`은 `user_data`, 디스크립터, 연산의 종류로 찾고, 하나나 모두를 `ECANCELED`로 끝낸다. 없으면 `ENOENT`다. `IORING_REGISTER_SYNC_CANCEL`도 있다. `TIMEOUT`은 시간이 차면 `ETIME`이고, 완료가 정한 수만큼 쌓이면 0이다. `MSG_RING`은 다른 고리에 완료나 등록한 파일을 보낸다.
- 완료는 `io_uring_enter` 때에만 완료 고리로 옮겨진다(커널의 `nuriteo_uring_take`). 제출만 하는 호출도 그때 끝나 있는 것은 옮기므로, 기다리지 않는 연산은 Linux처럼 호출이 돌아올 때 고리에 있다. 나중에 끝나는 연산은 다음 호출이 옮긴다. 호출 없이 고리만 들여다보는 프로그램을 위해, 돌고 있는 연산이나 옮기지 못한 완료가 있으면 제출 고리의 플래그에 `IORING_SQ_TASKRUN`을 세워 둔다. liburing의 `io_uring_peek_cqe`가 그것을 보고 호출한다. 완료 고리가 가득 차면 완료는 커널에 남고(`IORING_FEAT_NODROP`) `IORING_SQ_CQ_OVERFLOW`가 선다.
- 디스크립터는 커널이 완료를 들고 있는 동안 읽을 수 있다고 보인다(`poll`, epoll). `IORING_REGISTER_EVENTFD`의 eventfd에는 완료마다 1을 더한다(Linux는 함께 올린 완료들에 한 번 더하므로 수는 다를 수 있고, 0이 아니라는 것만 같다). `io_uring_enter`의 `IORING_ENTER_EXT_ARG`는 시한만 쓰고 시그널 마스크는 쓰지 않는다.
- `IORING_SETUP_*` 가운데 `CQSIZE`, `CLAMP`, `SUBMIT_ALL`, `R_DISABLED`, `SINGLE_ISSUER`, `DEFER_TASKRUN`, `COOP_TASKRUN`, `TASKRUN_FLAG`, `SQE128`, `CQE32`, `NO_MMAP`, `NO_SQARRAY`, `REGISTERED_FD_ONLY`, `ATTACH_WQ`를 지킨다. `SQPOLL`은 받되 도는 스레드가 없다. 고리의 플래그에 늘 `IORING_SQ_NEED_WAKEUP`이 있어 프로그램이 `io_uring_enter`를 부르고, 그때 제출한다. 완료를 도는 파일이 없으므로 `IOPOLL`의 읽기는 `EOPNOTSUPP`다. seccomp 필터는 고리의 연산을 보지 않는다(Linux도 그렇다).
- `fork`의 자식은 고리의 메모리를 복사해 가지므로 부모와 같은 고리를 쓰지 못한다.
- 닫히면 기다리던 연산은 버려진다. 스레드가 끝나면 그 스레드가 제출한 연산은 프로세스의 다른 스레드가 이어받고, 프로세스가 끝나면 취소된다.
- **Linux AIO**(`syscall/aio.rs`)의 읽기, 쓰기, `fsync`는 `io_submit` 안에서 끝난다. `IOCB_CMD_POLL`은 문맥마다 있는 보이지 않는 고리의 poll이다. `io_cancel`은 그것을 끊고 `EINPROGRESS`를 돌려주며, 결과는 사건으로 온다. `io_pgetevents`의 시그널 마스크는 호스트가 다음 호출에 쓸 것으로 먼저 맡긴다(`nuriteo_next_mask`).
- 없는 것: `splice`와 futex 연산, 자격 등록(`PERSONALITY`), NAPI, 묶음과 조금씩 쓰는 버퍼, 절대 시각으로 기다리기, 최소 대기 시간.
- 검증: 커널 테스트(`tests/uring.rs`), 시스템 콜을 직접 부르는 픽스처(`threads uring`, `threads rings`, `threads aio`, Linux의 출력과 비교), Alpine 루트에서 gcc로 liburing에 링크한 프로그램과 `fio`의 `io_uring`·`libaio` 엔진(`elf-root.test.ts`), 그리고 liburing의 테스트다.

**liburing의 테스트.** `pnpm build:liburing`이 고정한 릴리스(2.9)를 받아 sha256을 확인하고 테스트 201개를 riscv64 musl 정적 프로그램으로 만들고(`tooling/elf/liburing.ts`), `pnpm test:liburing`이 테스트마다 기계를 새로 부팅해 돌린다. 통과하지 않는 것은 이유와 함께 `packages/process-runtime/test/liburing-failures.json`에 있고, 규칙은 LTP의 목록과 같다([LTP](ltp.md) 2절). `LIBURING=<정규식>`은 고른 것만 돌린다. 지금은 161개가 통과하고, 20개는 스스로 해당 없음을 알리며, 20개가 통과하지 않는다. 스레드 수천 개를 만드는 7개는 바쁜 기계에서 결과가 달라져 견주지 않는다. CI는 이것을 돌리지 않으므로 io_uring을 바꾼 사람이 돌린다.

### 6.15 ptrace, gdb, 코어 덤프

`ptrace`, `process_vm_readv`, `process_vm_writev`가 있다(`syscall/ptrace.rs`, `task/ptrace.rs`, ELF 호스트의 `elf/trace.ts`). Alpine의 `strace`와 `gdb`가 그대로 돈다. 대상은 riscv64 프로그램이다.

**멈추는 곳.** 커널은 프로그램의 레지스터도 메모리도 보지 못한다. 그래서 추적받는 스레드는 스스로 커널에 온다. 그 스레드의 호스트가 멈출 수 있는 자리마다 `nuriteo_trace`를 레지스터와 함께 부르고, 그 호출이 돌아올 때까지 멈춰 있다.

- 자리는 다섯이다. 명령 사이(시그널을 보는 곳), 시스템 콜에 들어갈 때, 나올 때, `exit`과 `exit_group`의 직전, `clone`과 `fork`의 직전이다. 커널이 그 자리에서 멈출지 정한다. `PTRACE_CONT`로 가는 스레드는 시스템 콜 자리에서 바로 돌아온다.
- 추적받지 않는 스레드는 그 호출을 하지 않는다. 호스트의 깃발(`tracing.active`) 하나와 커널의 빈 표(`Tasks.trace`)를 보는 것이 비용의 전부다. 추적이 시작되면 커널이 시그널이 왔을 때와 같은 깃발을 올리고, 호스트가 `nuriteo_sigtake`에서 "추적자가 기다린다"는 답을 받아 자기 깃발을 켠다.
- 기다리던 시스템 콜은 끊고 나와서 멈춘다. Linux 안에서처럼 `ERESTARTSYS`(512), `ERESTARTNOHAND`(514), `ERESTART_RESTARTBLOCK`(516)이 추적자에게 보이고, 스레드가 다시 가면 같은 호출을 한다. 커널이 그 호출의 상태를 들고 있으므로 남은 시간이 이어진다.

**레지스터와 메모리.** 레지스터는 멈출 때 커널에 와 있어서 `GETREGSET`, `SETREGSET`, `GET_SYSCALL_INFO`는 커널이 답한다. 바뀐 레지스터는 `nuriteo_trace`의 답으로 돌아간다. 메모리는 부탁한다. `PEEKDATA`, `POKEDATA`, `process_vm_*`는 상대 스레드의 호출에 "이 주소를 읽어라(써라)"는 답을 주고, 상대의 호스트가 그 일을 한 뒤 다시 부르면 기다리던 쪽이 결과를 받는다. `process_vm_*`는 멈추지 않은 프로세스에도 되고, 이때는 상대가 명령 사이에서 잠깐 답한다. 한 번에 읽는 것은 64 KiB, 쓰는 것은 4 KiB이고 긴 것은 나누어 한다.

**중단점.** 추적자가 `ebreak`나 `c.ebreak`를 코드에 쓰면(`POKETEXT`, `/proc/<pid>/mem`) 그 자리에 온 스레드가 `SIGTRAP`(`TRAP_BRKPT`, `si_addr`는 그 주소)으로 멈춘다. pc는 riscv64 Linux에서처럼 `ebreak`를 가리킨다. 추적자가 원래 명령을 돌려놓고 `CONT`하면 그 명령부터 돈다. 추적자가 없으면 시그널의 기본 동작이나 핸들러가 돈다.

- 번역된 코드에는 추적을 위한 검사가 없다. 추적자의 쓰기는 `fence.i`와 같은 길을 간다. 호스트가 바이트를 쓴 뒤 코드의 세대(`space.changing`)를 올리고, 스레드마다 다음에 번역된 코드로 들어갈 때 바뀐 코드의 번역을 버리고 다시 번역한다.
- 추적자는 페이지의 보호와 관계없이 읽고 쓴다. 프로그램의 코드는 읽기 전용이기 때문이다. `process_vm_readv`와 `process_vm_writev`는 Linux처럼 상대 프로그램에 허락된 것만 한다.
- riscv64에는 한 명령씩 가는 요청이 없으므로 gdb가 다음 명령마다 임시 중단점을 놓는다. `next`, `step`, `finish`, `watch`가 모두 이렇게 된다. 그래서 `watch`는 느리다.

**`/proc/<pid>/mem`과 `maps`.** 주소 공간은 실행기에 있으므로 둘 다 실행기가 답한다. 다른 프로세스의 것은 `PEEKDATA`처럼 상대의 호스트에 부탁하고, 자기 것은 커널이 그 호출에 524를 돌려주어 부른 호스트가 직접 한다. 여는 권한은 추적할 권한과 같다(없으면 `EACCES`). 프로세스가 끝난 뒤 읽은 `mem`은 0바이트다.

- 어떤 파일이 어디에 매핑되었는지는 호스트가 게스트 메모리의 표에 적는다(`elf/files.ts`). `maps`의 이름, 권한, 오프셋이 여기서 나온다. 매핑은 파일의 복사본이라 프로그램의 동작은 이 표와 무관하다. 권한은 페이지마다 적혀 있는 것이다(`elf/rights.ts`).
- 공유 창(`elf/window.ts`)의 매핑은 `s`로 보이고, 실행기가 디스크립터를 쥔 파일의 것에는 이름이 있다.
- `/proc/<pid>/task/<tid>`에도 `mem`, `maps`, `status`가 있고, 스레드 번호로 연 `/proc/<tid>`는 목록에 없지만 열린다.

**요청.** `TRACEME`, `ATTACH`, `SEIZE`, `INTERRUPT`, `LISTEN`, `DETACH`, `CONT`, `SYSCALL`, `KILL`, `SETOPTIONS`, `GETEVENTMSG`, `GETSIGINFO`, `SETSIGINFO`, `GETREGSET`과 `SETREGSET`(`NT_PRSTATUS`, `NT_PRFPREG`), `PEEKTEXT`, `PEEKDATA`, `POKETEXT`, `POKEDATA`, `GET_SYSCALL_INFO`다. 옵션은 `TRACESYSGOOD`, `TRACEFORK`, `TRACEVFORK`, `TRACEVFORKDONE`, `TRACECLONE`, `TRACEEXEC`, `TRACEEXIT`, `EXITKILL`이다.

- 스레드마다 따로 추적받는다. 멈춤은 `wait4`와 `waitid`로 추적자에게 가고, 부모가 따로 있으면 끝난 상태는 추적자가 본 다음 부모가 받는다.
- 추적할 수 있는 것은 같은 사용자의 프로세스이거나 `CAP_SYS_PTRACE`가 있을 때다. 멈추지 않은 스레드에 하는 요청은 `ESRCH`다. 멈춘 스레드도 `SIGKILL`에는 끝난다.
- 추적자가 끝나면 추적은 풀리고, `EXITKILL`이 있으면 대상이 `SIGKILL`로 끝난다.
- `/proc/<pid>/status`에 `TracerPid`와 `t (tracing stop)`이 보인다.

**코어 덤프.** 기본 동작이 코어인 시그널로 프로그램이 끝나면 ELF 코어를 남긴다(`task/coredump.rs`, `syscall/coredump.rs`, `elf/core.ts`). `RLIMIT_CORE`의 기본값은 0이므로 `ulimit -c`로 올려야 한다. 한도가 4096보다 작거나 `PR_SET_DUMPABLE`이 0이거나 `core_pattern`이 비었으면 남기지 않는다.

- 커널에는 메모리도 레지스터도 없으므로 프로세스를 바로 끝내지 않는다. 모든 스레드가 추적받는 스레드처럼 레지스터를 들고 `nuriteo_trace`에 와서 멈춘다. 다 모이면 시그널을 받은 스레드의 호스트가 답으로 "코어를 써라"를 받고, `nuriteo_core`로 파일과 커널이 아는 노트를 받아 메모리를 쓴 뒤 알린다. 그때 프로세스가 끝나고 상태에 코어 비트(`WCOREDUMP`, `CLD_DUMPED`)가 선다. 쓰지 못했으면 비트가 없다.
- `SIGKILL`은 덤프를 기다리지 않는다. 5초 안에 오지 않는 스레드와 끊을 수 없는 일(`fork`)을 하는 스레드는 빼고 쓴다.
- 이름은 `/proc/sys/kernel/core_pattern`(기본값 `core`)과 `core_uses_pid`를 따른다. `%p %P %i %I %u %g %d %s %t %h %e %f %E %c %%`를 안다. 파일은 프로세스의 권한으로 만들고, 있던 것은 지우고 새로 만든다.
- 노트는 스레드마다 `NT_PRSTATUS`와 `NT_FPREGSET`, 벡터를 쓴 스레드면 `NT_RISCV_VECTOR`, 그리고 `NT_PRPSINFO`, `NT_SIGINFO`, `NT_AUXV`, `NT_FILE`이다. 무엇을 쓸지는 `/proc/<pid>/coredump_filter`가 정하고, 기본값(`0x33`)이면 프로세스의 메모리만 쓴다. 바꾸지 않은 파일 매핑은 주소만 남고 디버거가 `NT_FILE`의 파일에서 읽는다. 프로그램이 `MADV_DONTDUMP`로 뺀 메모리(비밀 키 따위)는 내용이 들어가지 않고, `fork`한 자식에서도 그렇다.
- 0인 페이지는 파일의 구멍이다. 코어의 크기에는 들고 자리는 차지하지 않는다.
- `core_pattern`이 `|`로 시작하면(프로그램에 넘기는 것) 코어를 남기지 않는다. 다른 프로세스와 나누는 메모리(`elf/window.ts`)도 들어가지 않는다. Linux의 기본값은 이름 없는 공유 메모리를 넣는다. riscv64가 아닌 프로그램은 코어를 남기지 않는다.

**없는 것과 Linux와 다른 것.**

- `PTRACE_SINGLESTEP`은 `EIO`다. riscv64 Linux에도 없다. `GETREGS`와 `PEEKUSER`도 `EIO`다.
- `PTRACE_O_TRACESECCOMP`는 `EINVAL`이다. `strace --seccomp-bpf`는 필터 없이 돈다고 알리고 그대로 간다.
- gdb의 `catch syscall`은 gdb가 riscv64에서 지원하지 않는다. 하드웨어 감시점도 없다.
- 스레드 정보는 `libthread_db` 없이 본다. gdb는 스레드를 `LWP`로 부르고, 스레드 지역 변수는 읽지 못한다.
- riscv64가 아닌 프로그램(내장 명령, Node, WASI)은 추적할 수 없다(`EPERM`).
- 추적자는 스레드가 아니라 프로세스다. 한 프로세스의 어느 스레드나 요청할 수 있다.
- 끊겼다 이어진 `nanosleep`은 `restart_syscall`이 아니라 제 이름으로 보인다. `epoll_pwait`처럼 Linux에서 `EINTR`이 되는 호출도 다시 한다.

검증은 커널 테스트(`crates/system-core/tests/ptrace.rs`, `coredump.rs`), 픽스처(`threads ptrace`와 `threads breakpoint`, Linux의 출력과 비교), Alpine 루트의 `strace`(`elf-root.test.ts`: 파이프라인을 `-f`로, `-c`, 자는 프로세스에 `-p`, 호출을 실패시키는 `-e inject`)와 `gdb`(중단점, `bt`, 변수를 읽고 바꾸기, `next`, `step`, `finish`, 다른 스레드가 바꾸는 변수의 `watch`, 도는 프로세스에 `-p`, 코어 덤프의 `bt`), LTP의 `ptrace`와 `cma` 테스트(`docs/design/ltp.md`)다.

### 6.16 키와 키링

`add_key`, `request_key`, `keyctl`은 Linux `security/keys`의 규칙을 따른다. 키와 키링은 `task/keys.rs`에, 호출하는 쪽이 무엇을 할 수 있는지는 `syscall/keys.rs`에 있다. 답은 실제 커널에서 같은 프로그램(`threads keys`)을 돌려 맞추었다.

- **종류.** `user`, `logon`, `keyring`, `big_key`가 있다. 다른 종류는 `add_key`에서 `ENODEV`, 찾을 때는 `ENOKEY`다. `big_key`는 1 MiB에서 한 바이트 모자라는 데까지 담고, Linux와 달리 늘 메모리에 있다. 이름과 함께 프레임 하나에 들지 않는 내용은 `nuriteo_key_data`가 앞부분을 먼저 나른다.
- **소유.** 키는 그것을 가리키는 키링과 스레드가 잡고 있고 마지막 것이 놓으면 사라진다. 키링은 서로를 돌아 가리킬 수 없어(`EDEADLK`) 세는 것으로 충분하다.
- **키링.** 스레드, 프로세스, 세션, 사용자, 사용자 세션, 오래 남는(persistent) 키링이 있다. 스레드가 만드는 스레드는 프로세스와 세션의 것을 함께 쓰고, 만든 쪽에 스레드 키링이 있으면 자기 것을 새로 받는다. `fork`와 `execve`는 세션만 넘긴다. 파일 시스템 사용자(`fsuid`)가 바뀌면 스레드 키링의 주인도 바뀐다. 사용자의 키링은 사용자 네임스페이스마다 따로 있고, 이름으로 들어가는 세션도 그 네임스페이스 안에서만 찾는다.
- **권한.** 가진 이, 주인, 그룹, 나머지의 비트를 Linux처럼 본다. 가졌다는 것은 자기 키링에서 찾아갈 수 있다는 뜻이고, 여섯 단계 아래까지 찾는다. 번호는 부른 쪽의 사용자 네임스페이스에서 본 것이다.
- **없는 키를 청하면.** 알려 줄 말(callout)을 함께 준 `request_key`는 Linux처럼 `/sbin/request-key`를 띄워 키를 만들게 한다. 커널이 스스로 시작하는 프로그램은 이것뿐이다. init의 자식으로, root로, 기계가 시작할 때의 네임스페이스에서, 디스크립터 없이 돈다. 인자는 `create`, 키의 번호, 청한 이의 uid와 gid, 청한 이의 스레드·프로세스·세션 키링의 번호다. 새 세션 키링에는 그 키를 만들 권한(`.request_key_auth`)이 들어 있다.
  - 도우미는 `KEYCTL_ASSUME_AUTHORITY`로 권한을 쥐고 `KEYCTL_INSTANTIATE`, `INSTANTIATE_IOV`, `NEGATE`, `REJECT` 가운데 하나로 끝낸다. 권한은 한 번 쓰면 끝난다. 쥐고 있는 동안은 청한 이의 키링에 있는 것도 청한 이의 자격으로 찾고, `KEY_SPEC_REQKEY_AUTH_KEY`와 `KEY_SPEC_REQUESTOR_KEYRING`이 통한다. 권한이 없으면 전처럼 `EPERM`이다.
  - 청한 호출은 도우미가 끝날 때까지 기다리고 `SIGKILL` 말고는 끊지 못한다. 만드는 중인 키를 쓰려는 다른 호출은 만들어질 때까지 기다리며, 이것은 시그널이 끊는다. 도우미가 아무것도 하지 않고 끝나면 60초 동안 `ENOKEY`로 기억한다.
  - 프로그램이 없으면 그 프로그램이 없는 Linux와 같다. 처음에는 `ENOENT`이고 60초 동안은 `ENOKEY`다. `/sbin`에는 root만 쓸 수 있으므로 사용자가 root로 도는 프로그램을 넣을 길은 아니다.
- **Diffie-Hellman.** `KEYCTL_DH_COMPUTE`는 `user` 키 셋(비밀 수, 소수, 밑)으로 공유 비밀을 셈하고, 청하면 SHA-256으로 키를 끌어낸다(`modular.rs`, `hash.rs`). 셈하는 동안 커널 전체가 기다리므로 소수는 1536비트부터 4096비트까지다(`EINVAL`). Linux는 위를 이렇게 막지 않는다. 다른 해시는 `ENOENT`다.
- **끝.** 만료되거나 취소된 키는 `/proc/sys/kernel/keys/gc_delay`초 뒤에 키링에서 빠진다. 따로 도는 것이 없어 키를 다루는 다음 호출이 뺀다. 무효로 한 키는 바로 빠진다.
- **한도.** 사용자마다 키의 수와 바이트를 세고 `maxkeys`, `maxbytes`, `root_maxkeys`, `root_maxbytes`를 넘으면 `EDQUOT`이다. `/proc/keys`는 읽는 이가 볼 수 있는 키를, `/proc/key-users`는 사용자마다의 합을 보인다.
- **없는 것.** 공개 키 연산(`KEYCTL_PKEY_*`)과 `KEYCTL_WATCH_KEY`는 그 기능 없이 빌드한 Linux처럼 `EOPNOTSUPP`이고 `KEYCTL_CAPABILITIES`에도 없다. `asymmetric`, `encrypted`, `trusted` 종류는 `ENODEV`다. `asymmetric`은 커널이 X.509와 RSA를 새로 가져야 하고, 그것을 쓸 모듈 서명이나 IMA가 여기 없다. `trusted`는 TPM이 지키는 키인데 TPM이 없어 지킨다고 말할 수 없다. `encrypted`는 디스크의 파일 시스템이 쓸 키를 사용자에게서 감추는 것인데 여기에는 그 키를 쓸 암호화가 없다. 규칙으로 제한하는 키링(`KEYCTL_RESTRICT_KEYRING`에 종류를 준 것)은 규칙을 가진 종류가 없어 `ENOENT`다. 아무것도 더 받지 않게 하는 제한은 있다.

### 6.17 eBPF

`bpf`는 프로그램을 읽어 들여 검증하고 해석기로 돌린다(`crates/system-core/src/bpf`, `syscall/bpf.rs`). JIT는 없다. 고치지 않은 Alpine의 `bpftool`과 libbpf가 clang으로 만든 오브젝트를 올리고 붙인다(`elf-root.test.ts`).

**무엇을 고를지.** 이 커널에 물을 자리가 실제로 있고, 물은 답을 끝까지 지킬 수 있는 것만 있다. 반만 지키는 정책은 없는 것보다 나쁘다. 프로그램은 붙었다고 믿는데 아무것도 막지 않기 때문이다.

| 프로그램 | 어디서 도나 |
| --- | --- |
| `SOCKET_FILTER` | TCP가 아닌 소켓이 받는 것(`SO_ATTACH_BPF`, `SO_DETACH_BPF`, `SO_LOCK_FILTER`) |
| 고전 BPF | 같은 자리(`SO_ATTACH_FILTER`) |
| `CGROUP_DEVICE` | 장치를 열고 만들 때 |
| `CGROUP_SOCK` | 소켓을 만들 때(`INET_SOCK_CREATE`) |
| `CGROUP_SOCK_ADDR` | `bind`, `connect`, UDP `sendmsg`(IPv4와 IPv6). 주소와 포트를 바꿀 수 있다 |

고전 BPF는 eBPF로 옮기지 않고 따로 검사하고 돌린다(`bpf/classic.rs`). 점프가 앞으로만 가므로 명령 수(4096개까지)만큼 걸으면 끝나고, 검사는 Linux `bpf_check_classic`의 규칙이다. 받은 것의 끝을 넘어 읽으면 프로그램이 끝나고 버린다. `SKF_AD_*`로 프로토콜, 인터페이스, 프로세서, 난수, netlink 속성을 묻는다. 표시(mark), 큐, 해시, VLAN은 0이다. `SKF_NET_OFF`와 `SKF_LL_OFF`는 소켓이 받는 것 앞의 헤더를 읽는 것인데 여기에는 그 헤더가 없으므로 붙일 때 `EOPNOTSUPP`로 거절한다. 붙인 프로그램을 돌려받는 `SO_GET_FILTER`는 없다(`ENOPROTOOPT`).

맵은 `HASH`, `ARRAY`, `PERCPU_HASH`, `PERCPU_ARRAY`, `LRU_HASH`, `LRU_PERCPU_HASH`, `LPM_TRIE`, `ARRAY_OF_MAPS`, `HASH_OF_MAPS`다. 가득 찬 LRU 맵은 가장 오래 쓰지 않은 하나를 잊는다. Linux는 어림으로 여럿을 한 번에 잊으므로 무엇이 남는지는 조금 다르다. 맵 안의 맵은 한 겹이고, 만들 때 보인 맵과 모양이 같은 것만 들어가며, 검증기는 꺼낸 맵도 있는지 먼저 보게 한다. 키는 512바이트, 값은 1MiB까지이고 모든 맵을 합해 64MiB까지다(`ENOMEM`). 헬퍼는 맵의 찾기·고치기·지우기, 시각, 난수, 프로세서 번호, `get_current_uid_gid`(제어 그룹), `skb_load_bytes`(소켓)다. `BPF_MAP_FREEZE`, `BPF_OBJ_GET_INFO_BY_FD`, id로 찾기와 세기, `BPF_PROG_TEST_RUN`(소켓 필터), `/sys/fs/bpf`에 붙이는 `bpf` 파일 시스템의 핀이 있다.

**없는 것과 그 답.**

| 없는 것 | 답 | 까닭 |
| --- | --- | --- |
| `CGROUP_SKB` | 붙일 때 `EOPNOTSUPP` | 한 네임스페이스 안의 연결은 패킷이 아니라 바이트 큐 둘이어서 셀 것이 없다. 올리는 것은 된다: runc와 podman의 라이브러리가 그룹에 프로그램을 붙일 수 있는지 이것으로 알아본다. 패킷을 들여다보는 프로그램은 올라가지 않는다(`EACCES`) |
| XDP, tc | `EINVAL` | 위와 같다 |
| TCP 소켓의 `SO_ATTACH_BPF`와 `SO_ATTACH_FILTER` | `EOPNOTSUPP` | 위와 같다 |
| kprobe, 추적점, `perf_event`, LSM, struct_ops | `EINVAL` | 프로그램이 들여다볼 Linux의 함수와 구조체가 없다 |
| `RINGBUF` | `EINVAL` | 이것을 쓰는 프로그램(libbpf-tools, `bpftrace`, systemd)은 kprobe, 추적점, LSM, `cgroup/sysctl`에 붙어 사건을 보내는데 그 종류가 여기 없다. 맵만 있으면 비어 있는 고리를 기다릴 뿐이다 |
| `MMAPABLE` | `EINVAL` | 커널은 프로그램의 메모리를 보지 않는다 |
| BTF, 링크(`BPF_LINK_CREATE`), 묶음 명령, 프로그램 사이의 호출 | `EINVAL` | 위의 네 종류는 이것 없이 올라간다. libbpf가 스스로 물러선다 |
| 다른 종류의 `BPF_PROG_TEST_RUN` | `EOPNOTSUPP` | Linux는 524(`ENOTSUPP`)다 |

`unprivileged_bpf_disabled`는 2로 정해져 있다. `CAP_BPF`(또는 `CAP_SYS_ADMIN`)가 없으면 `EPERM`이고, 제어 그룹의 프로그램에는 `CAP_NET_ADMIN`도 있어야 한다.

**안전.** 올리는 프로그램은 믿지 않는다. 지키는 벽은 둘이다.

- 검증기(`verify.rs`)는 갈라지는 길을 모두 따라가며 레지스터마다 가질 수 있는 수의 범위와 가리키는 곳을 안다. 스택, 문맥, 맵의 값 밖을 읽거나 쓰는 것, 찾았는지 보지 않은 값, 쓰지 않은 스택을 읽는 것, 주소를 수로 내보내는 것, 끝나지 않는 고리를 거절한다. 커널의 주소를 수로 볼 수 있는 `CAP_PERFMON`의 예외는 두지 않는다. 명령은 65,536개까지, 따라가는 명령은 131,072개까지다(`E2BIG`). Linux의 백만 개보다 적어서 큰 프로그램은 Linux에서 되고 여기서 안 될 수 있다.
- 해석기(`run.rs`)는 검증기를 믿지 않는다. 주소는 수가 아니라 어느 메모리의 몇 번째인지를 담은 값이어서 커널의 메모리를 가리킬 방법이 없다. 접근마다 경계를 다시 보고 걸음 수를 세며, 어긋나면 프로그램이 0을 돌려준 것으로 친다(패킷은 버리고 접근은 막는다).

시험(`bpf/tests.rs`)은 아무렇게나 만든 프로그램 수만 개를 검증기에 넣고, 통과한 것을 돌려 해석기가 한 번도 어긋남을 만나지 않는지 본다. `threads bpf`는 맵과 거절과 소켓 필터를 실제 Linux와 견준다.

## 7. 전송

### 7.1 채널 배치

태스크마다 `SharedArrayBuffer` 채널 하나를 쓴다(`packages/protocol/src/kernel-channel/layout.ts`). 앞쪽 16개 `Int32` 칸이 제어 영역이고, 뒤에 슬롯 둘의 프레임이 온다.

| 칸 | 내용 |
|---|---|
| `signal` | 전달할 시그널이 있으면 0이 아니다 |
| `fatal` | 1이면 커널이 죽었고, 2이면 커널이 이 채널만 닫았다 |
| `version`, `task` | 배치 판(2)과 태스크 번호 |
| 슬롯 상태 둘 | `idle`, `request`, `response`, `dead` |
| 슬롯 용량 둘, `pendingBit` | 초인종에서 이 채널의 대기 비트 |

- **`sync` 슬롯(헤더와 1 MiB).** 곧 끝나는 호출과, 호출자가 일부러 멈추는 호출(`readFileSync`, `spawnSync`의 대기)이 쓴다. 호출자는 동기로 기다린다. 기다리는 동안 그 워커에서 다른 JS가 돌지 않으므로 겹치지 않는다.
- **`park` 슬롯(헤더와 64 KiB).** 이벤트 루프의 `epoll_pwait` 하나만 쓴다. `Atomics.waitAsync`로 기다리므로 걸려 있는 동안에도 `sync` 슬롯은 자유롭다. 슬롯이 하나뿐이면 이벤트 루프가 `epoll_pwait`에 걸린 동안 다른 시스템 콜을 보낼 수 없다.

클라이언트는 디스크립터를 논블로킹으로 열고, 기다림은 `park` 슬롯의 `epoll_pwait` 하나로 모은다. 그래서 끝나지 않는 소켓 읽기가 파일 쓰기를 막지 않는다. Node의 워커 스레드는 같은 프로세스의 다른 태스크이므로 자기 채널을 갖는다.

**초인종.** 커널 워커를 깨우는 `SharedArrayBuffer`가 하나 더 있다. `bell`, `parked` 두 칸 뒤에 채널마다 한 비트인 대기 비트맵(기본 1024비트)이 온다. 클라이언트는 요청을 쓰고 슬롯을 `request`로 바꾼 뒤 자기 비트를 세우고, 커널이 `parked`를 알렸을 때만 `bell`을 울린다. 커널은 비트맵의 낱말을 교환 한 번으로 가져가 그 비트의 채널만 처리한다. 채널 수가 늘어도 한 바퀴가 모든 채널을 훑지 않는다. 매 호출마다 울리는 방식보다 잠든 커널만 깨우는 방식이 처리량이 높았다(P1, 클라이언트 8개에서 초당 390만 회가 528만 회로).

**커널의 죽음.** 커널이 함정에 빠지거나 패닉하면 커널 호스트가 모든 채널의 `fatal`을 세우고 두 슬롯을 `dead`로 바꿔 깨운다. 클라이언트는 `EIO`로 끝난다. 표시만 세우고 깨우면 표시를 읽은 직후 잠드는 클라이언트가 영원히 기다리므로, 슬롯 상태의 모든 전이는 비교 후 교환이고 `dead`는 슬롯 상태 자체에 둔다. 커널이 채널 하나만 닫은 경우(`fatal`이 2)는 커널의 죽음과 구분된다.

### 7.2 돌다가 기다린다

동기 클라이언트는 슬롯 상태를 2,000번(`SYNC_SPIN_BUDGET`) 확인한 뒤에야 `Atomics.wait`으로 잠든다. 근거는 P1 실험이다(Chrome 158, Apple M2 Max 12코어, 493회 실행에서 23억 8천만 호출, 체크섬 불일치와 잃은 깨움 0). 클라이언트 하나, 페이로드 0에서 기다리기만 하면 호출당 중앙값 6.3 µs, 2,000번 돌다가 기다리면 0.13 µs였다. 200 이하는 무너지고 10,000 이상은 CPU만 더 썼다. 코어보다 바쁜 워커가 많을 때도 이 범위에서 완만하게 느려졌다.

같은 실험에서 커널 워커 하나가 호출을 차례로 처리하므로, 모든 클라이언트가 호출만 반복하는 최악의 경우 대기 시간은 바쁜 클라이언트 수에 비례했다(256바이트 호출, 8개에서 중앙값 2.4 µs, 16개에서 4.4 µs). 실제 프로세스는 호출 사이에 일을 하므로 구조를 유지한다. 쉬는 프로세스는 비용이 없다. 커널과 클라이언트 16개가 `waitAsync`로 쉴 때 CPU 사용은 측정되지 않았다.

### 7.3 커널 워커의 루프

```
반복:
  대기 비트가 선 채널을 처리하고, 호스트 사건과 만료된 타이머를 처리한다
  일이 있었고 8 ms 넘게 바빴으면 매크로태스크 하나만큼 양보한다
  일이 없으면 2,000번 돌며 요청을 확인한다
  그래도 없으면 parked를 세우고, 비트맵과 호스트 사건을 한 번 더 확인한 뒤
  Atomics.waitAsync(bell)로 브라우저 이벤트 루프에 돌아간다
```

`waitAsync`를 쓰는 이유는 커널 워커가 브라우저의 비동기 결과(중계의 `fetch`, 워커 시작, 넷 포트 메시지)를 받아야 하기 때문이다. 8 ms 양보가 없으면 부하 중에 호스트 사건이 굶는다(`KERNEL_BUSY_SLICE_MS`, `packages/protocol/src/kernel-channel/server.ts`). `parked`를 세운 뒤 다시 확인하므로 깨움을 잃지 않는다. 클라이언트는 요청을 쓰고 비트를 세운 뒤 `parked`를 읽고, 커널은 `parked`를 세운 뒤 비트맵을 읽는다. `Atomics`는 순차 일관적이므로 둘 중 하나는 상대를 본다. 이 순서는 모든 끼어들기 경우를 결정적으로 훑는 시험이 확인한다(`packages/protocol/test/kernel-channel/doorbell-interleaving.test.ts`). 저장소는 동기이므로 이 루프를 떠나지 않는다.

### 7.4 메인 스레드의 비동기 경로

페이지의 메인 스레드는 `Atomics.wait`을 쓸 수 없다. 같은 프레임을 같은 채널에 쓰고 `Atomics.waitAsync`로 응답을 기다린다(`AsyncClient`). 요청은 큐로 직렬화한다. 메인 스레드가 보내는 호출은 논블로킹이라 큐가 막히지 않는다. 메인 스레드도 커널에게는 프로세스 하나(페이지 프로세스)다. 그래서 편집기의 파일 접근이 별도 경로가 아니라 같은 시스템 콜을 탄다.

## 8. 프로세스와 Node 계층

### 8.1 실행 파일과 실행기

커널이 실행 파일의 앞 256바이트를 읽어 종류를 정한다(`crates/system-core/src/syscall/spawn.rs`). `#!` 줄이면 그 해석기를 따라가고(네 단계까지, 넘으면 `ELOOP`), wasm 매직이면 wasm, ELF이면 ELF로 표시한다. 빈 파일이나 해석기가 없는 `#!` 줄은 `ENOEXEC`다. 그 밖의 형식은 스크립트로 표시하고, 커널 호스트가 경로로 내장 프로그램을 찾아 실행하거나 `ENOEXEC`로 거부한다. `nuriteo_exec`에서는 내장 프로그램의 자리 표시 파일만 그렇게 넘기고 나머지는 커널이 `ENOEXEC`로 답한다. 셸이 그 답을 보고 파일을 스크립트로 읽기 때문이다. wasm 이미지는 실행기가 WASI preview 1 명령으로 돌린다(`packages/process-runtime/src/wasm-runner.ts`, [G3 계획](virtual-kernel-g3.md)). ELF 이미지는 riscv64이면 CPU 해석기가 돌린다(`packages/process-runtime/src/elf-runner.ts`, [G4 계획](virtual-kernel-g4.md)). 호스트가 해석기 모듈을 주지 않았으면 `ENOEXEC`다. 웹 앱은 준다.

`node_modules/.bin`의 실행 파일은 `#!/usr/bin/env node`로 시작하고, npm의 수명 주기 스크립트는 `sh -c`로 실행된다. 그래서 내장 프로그램은 `/bin/sh`, `/bin/bash`(셸의 bash 모드), `/usr/bin/env`, `/bin/node`(Node 계층)이고, 여기에 코어 유틸리티(8.9절)가 더해진다(`packages/process-runtime/src/system-programs.ts`).

`PATH` 탐색은 Linux처럼 호출하는 쪽(셸과 Node 계층)이 한다(`packages/process-runtime/src/exec.ts`). 커널은 절대 경로나 `dirfd` 기준 경로만 받는다. 셸은 `execvp`처럼 `ENOEXEC`인 파일을 셸 스크립트로 다시 실행한다.

실행기는 프로세스 워커 안에서 `ProcessImage`(경로, `argv`, `envp`, 종류)를 받아 프로그램을 고른다. 프로그램은 `ProgramContext`(시스템 콜 클라이언트, 인자, 환경)를 받아 종료 코드를 돌려주는 함수다(`packages/process-runtime/src/runner.ts`). 커널 호스트 쪽에서는 `RunnerFactory`가 실행기를 만들고, 실행기의 `gone`이 끝나면 커널에 알린다(`packages/browser-host/src/kernel/process-host.ts`).

터미널 설정은 `stty`가 맡는다(`packages/process-runtime/src/coreutils/stty.ts`). GNU coreutils 9.1의 `stty`를 Linux와 glibc 기준으로 옮겼다. `-a`, `-g`와 그 문자열로 되돌리기, `size`, `speed`, `rows`, `cols`, `line`, `sane`, `raw`, `cooked`, `cbreak`, 모드 플래그와 제어 문자(`^C`, `undef`, 수 표기), `-F`, 오류 문구와 종료 상태가 GNU와 같다. glibc가 하는 일도 따라 한다. 제어 문자는 32칸으로 다루고 커널에는 앞의 19칸만 넘긴다. `ispeed`나 `ospeed` 하나만 바꾸면 GNU처럼 "unable to perform all requested operations"로 끝난다. pty는 `cs8 cread -parenb`를 강제하므로 `parenb`, `cs7`, `-cread`는 glibc처럼 `EINVAL`로 끝난다. 기대값은 Debian bookworm에서 util-linux `script`가 만든 pty로 기록한다(`test/conformance/cases/u-stty.ts`). 대조 사례의 `tty: true`는 표준 입력을 새 pty의 슬레이브이자 제어 터미널로 준다. 새 pty의 `stty -a`와 `stty -g`는 Linux 6.17의 새 pty와 같았다(2026-12-13, 실측).

### 8.2 프로세스 생성은 `spawn`이다

JS 실행기는 `fork`를 할 수 없다. 실행 중인 JS 스택을 복제할 방법이 없기 때문이다. 그래서 확장 시스템 콜 `nuriteo_spawn`을 둔다. 의미는 `posix_spawn`과 같다. `dirfd` 기준 경로, 자식의 디스크립터 조작 목록, 프로세스 그룹, 세션, 시그널 마스크와 기본값을 인자로 받는다. `clone`, `clone3`, `execve`, `execveat`는 `ENOSYS`다. CPU 상태를 복제할 수 있는 번역기 실행기가 생기면 그때 구현한다.

Node의 `child_process.spawn`은 다음 흐름이다(`packages/node-layer/src/bindings/child.ts`).

1. 부모가 `pipe2`로 표준 입출력용 파이프를 만든다.
2. 부모가 `nuriteo_spawn`을 부른다. 커널이 프로세스 항목과 디스크립터 표를 만든다.
3. 커널이 `Host::start_process`를 부른다. 커널 호스트가 프로세스 워커와 채널을 준비한다.
4. 자식 실행기가 프로그램을 돌린다.
5. 자식이 `exit_group`을 부르면 좀비가 되고 부모에게 `SIGCHLD`가 간다.
6. 부모가 `wait4`로 상태를 거둔다.

`spawnSync`는 부모가 `sync` 슬롯에서 자식의 파이프들을 `ppoll`로 지켜보며 읽는 루프다. 종료만 기다리면 파이프가 찼을 때 자식이 멈춘다. `child_process.fork`의 IPC는 `socketpair(AF_UNIX)`의 한쪽 끝을 `NODE_CHANNEL_FD`가 가리키는 번호에 두는 방식이다.

**프로세스 워커는 미리 띄워 둔다.** 브라우저에서 커널 호스트는 워커 4개(`BROWSER_WARM`)를 미리 로드해 둔다(`WarmPool`, `packages/browser-host/src/kernel/worker-runner.ts`). 워커 하나는 태스크 하나(프로세스의 주 스레드나 스레드 하나)만 맡고 풀로 돌아가지 않는다. 그래서 프로그램은 자기를 시작한 실행기 외의 코드와 워커를 나누지 않는다. 풀의 워커 하나가 로드에 실패하면 다른 워커도 같은 이유로 실패하므로 미리 띄우기를 멈춘다.

**닫힌 채널의 메모리.** V8은 `SharedArrayBuffer`의 메모리를 그것을 가진 힙의 수집 압력에 세지 않는다. 커널 워커의 힙은 느리게 자라 수집이 거의 일어나지 않으므로, 끝난 프로세스의 채널(약 1.1 MB, 그중 1 MiB가 `sync` 슬롯)이 쌓여 긴 세션이 탭의 메모리를 다 쓴 적이 있다. 그래서 닫힌 채널이 64 MiB 쌓일 때마다 그 크기의 보통 `ArrayBuffer`를 만들었다 버린다. 이 버퍼의 페이지는 건드리지 않으므로 주소 공간만 쓰고 메모리는 쓰지 않는다(`ClosedChannels`, `process-host.ts`).

### 8.3 Node의 이벤트 루프

Node의 이벤트 루프를 `epoll`로 구현한다. Node 자신이 Linux에서 그렇게 한다(`packages/node-layer/src/loop.ts`).

```
반복:
  park 슬롯에 epoll_pwait을 시간 제한 없이 건다
  waitAsync의 프로미스로 브라우저 이벤트 루프에 돌아간다
  깨어나면 준비된 디스크립터마다 콜백을 하나씩, 각각 매크로태스크로 부른다
  살아 있는 핸들, 타이머, 호스트 작업이 없으면 종료 코드를 정해 exit_group을 부른다
```

- **`epoll_pwait`을 `waitAsync`로 기다린다.** 프로세스 워커가 브라우저 이벤트 루프로 돌아가야 네이티브 `import()`와 `WebAssembly` 비동기 컴파일을 쓸 수 있다. 그 사이 실행된 JS가 `readFileSync`를 불러도 `sync` 슬롯은 비어 있다.
- **타이머는 브라우저의 것을 쓴다.** 그래서 걸어 둔 `epoll_pwait`을 취소하고 다시 거는 일이 없다. Node처럼 타이머 핸들은 처음에 unref 상태이고, 참조된 타이머가 들어올 때 ref된다. 그래야 unref된 타이머만 남은 프로세스(TLS 서버의 핸드셰이크 제한 시간)가 끝난다.
- **콜백마다 스택을 비운다.** 마이크로태스크는 JS 스택이 비어야 돈다. Node는 콜백 사이에 `nextTick`과 마이크로태스크를 처리하므로 같은 순서를 지킨다. 이미 만료된 타이머는 `setImmediate`보다 먼저 돈다(`uv_run`의 순서). 같은 차례에 만료된 타이머 사이에서는 계층의 `runMicrotasks`가 마이크로태스크를 비운다.
- **호스트 작업도 살아 있는 핸들이다.** 커널이 모르는 비동기 작업(대기 중인 `WebAssembly` 컴파일 등)은 실행기가 센다. 세지 않으면 일이 남은 프로세스가 끝난다.
- **파이프와 소켓의 비동기 `fs.read`는 읽을 수 있을 때 읽는다.** libuv는 이를 스레드 풀에서 읽으므로 기다리는 동안 이벤트 루프가 돈다. 계층은 디스크립터를 `epoll`로 지켜보다 읽을 수 있게 되면 읽는다. 바로 읽으면 데이터가 올 때까지 프로세스 전체가 멈춘다. esbuild-wasm의 서비스가 stdin을 `fs.read`로 읽으면서 Go 타이머가 돌아야 해서 멈췄다.
- **처리되지 않은 거부**는 Node의 기본 동작(오류 출력과 종료 코드 1)으로 옮긴다.

### 8.4 시그널 전달

JS는 실행 중에 끊을 수 없다. 그래서 시그널은 두 지점에서 처리기에 닿는다.

- **시스템 콜 경계.** 채널의 `signal` 칸이 0이 아니면 클라이언트가 시스템 콜 전후에 `nuriteo_sigtake`를 불러 다음 시그널을 꺼내고 처리기를 부른다. 칸은 그 호출에서 커널이 지운다.
- **대기 중.** 커널이 재운 호출을 `EINTR`로 끊는다.

시스템 콜 없이 도는 JS 무한 루프는 `SIGINT`를 받지 못한다. `SIGKILL`은 다르다. 커널 호스트가 워커를 강제로 끝내고 커널이 프로세스를 좀비로 만든다.

### 8.5 Node 계층

#### 8.5.1 Node의 `lib/`를 그대로 쓴다

`packages/node-layer/third_party/node`는 Node v26.15.1의 `lib/` 전체(파일 2662개)를 고치지 않고 담는다(`third_party/node/PROVENANCE.md`의 "Patches: none"). `scripts/build-lib.ts`가 이를 표 하나(`lib-table.ts`)로 묶고, 커널 호스트가 이 표를 `SharedArrayBuffer`로 모든 프로세스에 나눈다. 원본은 컴파일할 때만 디코딩하고, 부팅 때는 Node가 부팅에 싣는 내장 모듈만 싣는다.

이 길은 P3 실험으로 골랐다. Node v24.17.0의 `lib/`가 직접 쓴 바인딩 약 940줄 위에서 Chrome 워커에 떴고, 모듈 170개, 약 8만 줄이 돌았다. 부트스트랩, `stream`, `fs`, `net`, 실제 `http` 서버와 클라이언트, CommonJS 로더가 동작했다. Node API를 직접 다시 쓰는 길과 비교해 일의 양이 바인딩 구현으로 줄고, 동작이 Node와 같다.

라이선스: Node는 MIT이고 저작권 고지를 함께 배포한다. 함께 넣는 의존성도 각자의 고지를 따른다(`third_party/node/LICENSE`, `native/PROVENANCE.md`).

#### 8.5.2 바인딩

`packages/node-layer/src/bindings/index.ts`가 `internalBinding` 70개를 등록한다. 55개가 구현되어 있고 15개는 자리만 있다.

- **구현.** `fs`, `fs_dir`, `fs_event_wrap`(inotify 위), `buffer`, `url`, `os`, `process_methods`, `credentials`, `timers`, `task_queue`, `async_wrap`, `async_context_frame`, `stream_wrap`, `pipe_wrap`, `tty_wrap`, `tcp_wrap`, `udp_wrap`, `cares_wrap`, `signal_wrap`, `process_wrap`, `spawn_sync`, `http_parser`, `js_stream`, `stream_pipe`, `tls_wrap`, `crypto`, `zlib`, `http2`, `worker`, `messaging`, `serdes`, `blob`, `wasi`, `contextify`, `module_wrap`, `performance`, `report`, `inspector`(일부) 등이다.
- **자리만 있음.** `quic`, `js_udp_wrap`, `block_list`, `heap_utils`, `v8`, `internal_only_v8`, `profiler`, `watchdog`, `cjs_lexer`, `locks`, `url_pattern`, `icu`, `sea`, `webstorage`, `sqlite`.

구현되지 않은 멤버를 읽으면 부를 때 `ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED`를 던지는 함수가 나온다(`src/registry.ts`). 오류가 그 멤버 이름을 말하므로 무엇이 빠졌는지 바로 보인다.

#### 8.5.3 `node-native.wasm`

`packages/node-layer/native/node-native.wasm`(4,596,487바이트)은 Node v26.15.1 타르볼의 C 소스를 고치지 않고 Zig 0.16.0으로 `wasm32-wasi`에 빌드한 것이다(`native/PROVENANCE.md`). zlib(Chromium의 1.4 판, SIMD 없음), brotli, zstd, llhttp 9.5.0, nghttp2 1.71.0, OpenSSL 3.5.10(어셈블리 없는 `linux-elf` 구성, 스레드 없음, QUIC 없음), `ncrypto`, Node의 루트 인증서 목록이 들어 있다. 그 위의 접착 코드(`compression.c`, `http_parser.c`, `http2.c`, `crypto.zig`, `openssl.cc`, `x509.cc`, `tls.cc`, `pqc.cc`, `digest.cc`)는 Node의 `src/*.cc`에서 V8 아래 부분을 옮긴 것이다. `node packages/node-layer/scripts/build-native.ts --check`는 다시 빌드해 바이트가 다르면 실패한다. 빌드 경로는 매핑되어 산출물에 호스트 경로가 없다.

- **런타임마다 인스턴스 하나다.** wasm32 메모리 하나는 크기와 상관없이 렌더러의 주소 공간을 약 8 GiB 예약한다. 그래서 바인딩마다 인스턴스를 만들지 않고, 런타임의 모든 바인딩이 처음 필요할 때 만든 인스턴스 하나를 나눈다(`src/native.ts`). 모듈 컴파일은 페이지마다 한 번이다.
- **필요할 때만 만든다.** 인스턴스는 그것이 필요한 첫 바인딩이 만든다. `node:http2`를 불러오기만 하는 것(undici가 그렇다)도 세션을 처음 만들 때까지 만들지 않는다.
- **유틸리티는 쓰지 않는다.** `gzip`과 `tar`(8.9절)는 이 모듈을 싣지 않는다. 몇백 바이트의 일에 모듈 전체를 싣는 비용이 크기 때문이다.

#### 8.5.4 모듈 로딩

모듈 해석과 로드는 Node의 코드를 따르고, ES 모듈의 연결은 브라우저가 한다. 세부는 `packages/module-loader/README.md`에 있다.

- 게스트 워커가 `import("/__vfs/<실제 경로>")`를 부른다. 모듈 서비스 워커가 요청을 도우미 워커(`ModuleHost`)에 넘기고, 도우미가 커널에서 파일을 읽고 가져오기를 해석하고 소스를 바꿔 답한다. 바꾸는 것은 지정자(가상 URL로), `import.meta`, 계산된 `import()`(실행 시 해석 함수로)이고, CommonJS 파일은 ESM 겉모습으로 낸다. 줄 번호는 움직이지 않는다.
- 해석기 `Resolver`는 Node v26.15.1의 ESM과 CommonJS 해석을 오류 코드까지 옮긴 것이다. 서비스 워커가 아니라 도우미 워커에서 돈다. 서비스 워커는 언제든 재시작할 수 있으므로 모든 로드는 URL과 파일 시스템의 순수 함수여야 하고, 같은 요청은 같은 바이트를 받는다.
- **사용자 조건(`--conditions`)은 모듈 URL에 실린다**(`__vk_c`). 도우미는 조건마다 해석기를 따로 두고, 그 URL의 정적 가져오기를 같은 조건으로 해석한다. `react-router dev`는 `--conditions=development`로 자신을 다시 띄우는데, 조건 없이 해석하면 개발용 모듈 사본이 둘이 되어 다시 시작이 실패했다.
- **ES 모듈이 자기 패키지를 `require`하는 리터럴은 미리 연결하지 않는다.** 스캔은 주석도 읽고, parse5(와 Vite가 묶은 사본)는 주석에 `require('parse5')`를 적는다. 그 진입점이 지금 연결 중인 모듈을 정적으로 가져오므로 미리 연결의 `import()`가 자기 가져오는 쪽을 기다려 그래프가 평가되지 않았다(Angular의 `ng serve`가 `index.html`에서 멈췄다).
- 순환 가져오기, 살아 있는 바인딩, 최상위 `await`이 호스트 Node와 같은 결과를 냈다(P4, Chrome 158). 실제 Vite 8의 진입 그래프가 이 방식으로 연결된다.
- **아직 가져오지 않은 ES 모듈의 `require()`.** Node는 그 그래프를 동기로 평가하지만 브라우저는 모듈을 비동기로만 연결한다. 그래서 계층이 acorn으로 모듈을 함수 본문으로 바꿔 직접 평가한다(`src/require-esm.ts`). 안쪽 스코프가 같은 이름을 선언한 가져오기는 시작할 때 한 번 복사된다. 이렇게 평가된 모듈을 나중에 브라우저가 정적 `import`로 연결하면 두 번째 인스턴스가 된다.
- **네이티브 애드온.** `.node` 파일의 `require()`는 `ERR_DLOPEN_FAILED`를 던진다. napi-rs 로더는 이를 잡고 wasm 경로로 넘어간다. 대체표에 없는 네이티브 패키지는 원인을 말하는 오류로 끝난다(8.6절).

#### 8.5.5 비동기 컨텍스트

Chrome에는 `AsyncContext`도, 그것을 켜는 플래그도 없다. 엔진이 비동기 컨텍스트를 이어 주지 않으므로 `AsyncLocalStorage`(Next가 요청마다 의존한다)를 계층이 세 곳에서 잇는다(`src/async-context.ts`).

1. **프로미스 반응.** `Promise.prototype.then`이 등록 시점의 컨텍스트 프레임을 기억해 콜백을 그 안에서 부른다. `Promise.reject`와 던지는 `then` 콜백은 거절된 프로미스에 컨텍스트 프레임을 남겨 `'unhandledRejection'` 처리기가 그 안에서 돈다.
2. **`await`.** 게스트 소스의 `await x`를 `__vkA(await(__vkv=x,__vkf=__vkF(),__vkv),__vkf,__vkv=__vkf=void 0)`로 바꾼다. 컨텍스트 프레임은 피연산자를 평가한 뒤에 읽으므로 호출된 함수 안의 `enterWith`가 V8처럼 호출자에게 이어진다. 거절된 `await`이 떨어지는 `catch`와 `finally`, `for await`의 암묵적 대기, `await using`의 해제도 컨텍스트 프레임을 되돌린다. 바꾸는 자리는 경로마다 하나다. CommonJS, `vm`, `new Function`과 `AsyncFunction`, 직접 `eval`의 문자열 리터럴, `require(esm)`은 계층이, 브라우저가 연결하는 ES 모듈은 모듈 도우미가, `--input-type=module`과 `data:` 모듈은 `EsmRuntime`이 바꾼다. `import()`가 평가하는 모듈은 맨 앞의 `__vk_rt.enter()`로 그 호출의 컨텍스트 프레임에서 시작한다(1행만 16열 밀린다). 이미 바뀐 소스는 다시 바꾸지 않는다.
3. **바인딩 콜백.** 바인딩이 게스트를 부르는 길은 `Loop.callback(resource, fn)` 하나이고, 자원(`bindings/async-wrap.ts`의 `AsyncWrap`)이 만들어질 때의 컨텍스트 프레임에서 부른다. Node의 `MakeCallback`과 같다.

바꾸기 계획(삽입 위치 목록)은 내용 해시를 키로 `/home/user/.cache/nuriteo/await-plans`에 남겨 다른 프로세스와 다음 세션이 다시 파싱하지 않는다(`src/await-store.ts`). 키마다 칸 후보가 넷이다. 칸이 하나이던 때는 TypeScript의 `typescript.js`(6 MB, 파싱 약 185 ms)가 다른 소스와 한 칸을 다투어 프로세스마다 다시 파싱됐다. 모듈 도우미는 같은 계획을 자기 출처의 IndexedDB에 둔다. Node의 `lib/`는 바꾸지 않는다. 호스트 Node 26.15.1을 기준으로 한 시나리오(`packages/node-layer/test/async-context-scenarios/`)가 바이트 단위로 같다.

남은 차이는 14절에 있다.

#### 8.5.6 암호

`internalBinding('crypto')`는 Node가 쓰는 OpenSSL 그 자체 위에 있다. `native/openssl.cc`와 이웃 파일이 `src/crypto/*.cc`에서 V8을 뺀 부분이다. 그래서 결과와 오류 문자열이 호스트 Node와 바이트 단위로 같다. 무작위 값은 커널의 `getrandom`이 OpenSSL의 DRBG를 채운다.

| 멤버 | 구현 | 검증 |
|---|---|---|
| `Hash`, `Hmac`, `oneShotDigest`, `HashJob`, `HmacJob`, `getHashes` | 이름, 별칭, 목록은 OpenSSL의 것이다(`native/digest.cc`). 계산은 wasm에서 더 빠른 쪽이 한다. MD5, SHA-1, SHA-3, SHAKE, BLAKE2는 `native/crypto.zig`, SHA-2, RIPEMD-160, SM3와 나머지는 OpenSSL의 EVP. HMAC은 OpenSSL | Node 테스트, 차등, `test/bench-digest.ts` |
| `CipherBase`, `getCiphers`, `getCipherInfo` | OpenSSL 기본 공급자의 모든 암호. 레거시 공급자의 암호는 호스트처럼 `ERR_OSSL_EVP_UNSUPPORTED` | 차등, Node 테스트 |
| `PBKDF2Job`, `ScryptJob`, `HKDFJob`, `Argon2Job`, `RandomPrimeJob`, `CheckPrimeJob` | OpenSSL. 스레드 풀이 없으므로 비동기 작업은 루프의 다음 차례에 동기로 돈다 | RFC 6070, 7914, 5869, 차등 |
| `KeyObjectHandle`, 키 쌍 생성 작업 | RSA, RSA-PSS, EC(OpenSSL의 모든 곡선), Ed25519, Ed448, X25519, X448, DSA, DH. PEM, DER, PKCS#1, PKCS#8(암호화 포함), SPKI, SEC1, JWK, 원시 키 | 차등, 호스트 Node와 양방향 교차 검증 |
| `Sign`, `Verify`, `SignJob`, `publicEncrypt` 등, `ECDH`, `DiffieHellman`, `DHBitsJob`, `ECDHBitsJob` | OpenSSL | 차등, 교차 검증, `jose`와 `jsonwebtoken` |
| `AESCipherJob`, `ChaCha20Poly1305CipherJob`, `RSACipherJob`, `KmacJob`, `RSAKeyExportJob`, `ECKeyExportJob` | OpenSSL. 다만 4 KiB 이상의 비동기 AES-CTR, AES-CBC, AES-GCM(128비트와 256비트 키)은 엔진의 SubtleCrypto가 한다(`bindings/webcrypto.ts`의 `ENGINE_AES_MIN_BYTES`). 결과는 비트 단위로 같고, 엔진이 거부하면 OpenSSL로 다시 돌려 Node의 오류를 낸다 | Node의 `test-webcrypto-*`, 문턱 주변 24개 크기의 차등 시나리오 |
| ML-DSA, ML-KEM, SLH-DSA(키, 서명, `KEMEncapsulateJob`, `KEMDecapsulateJob`, WebCrypto) | OpenSSL과 `native/pqc.cc`. WebCrypto의 SLH-DSA는 Node 26.15.1에도 없다 | 차등, 교차 검증, Node의 PQC 테스트 |
| `parseX509`, `X509Certificate` | OpenSSL과 `native/x509.cc` | Node의 `test/fixtures/keys` 인증서와 키로 차등, `test-crypto-x509.js` |
| `SecureContext`, 루트 저장소, `getSSLCiphers` | OpenSSL과 `native/tls.cc`. 루트 저장소는 Node의 `src/node_root_certs.h`를 그대로 넣었다. `NODE_EXTRA_CA_CERTS`와 `--use-system-ca`는 게스트의 파일을 읽는다. 저장소는 실제 TLS 연결이 처음 필요로 할 때 만든다 | 차등, Node의 `test-tls-*` |
| `setEngine`, `setEngineKey`, `setClientCertEngine` | API는 있으나 wasm에는 공유 객체를 읽을 길이 없어 어떤 엔진도 읽히지 않는다. 오류는 OpenSSL의 것이다 | 차등 |
| `secureHeapUsed`, `secureBuffer` | 보안 힙이 없다(`OPENSSL_NO_SECURE_MEMORY`. wasm에는 mlock도 보호 페이지도 없다). `--secure-heap`을 주면 "Unable to initialize openssl secure heap."을 쓰고 사용량은 0이다 | 차등 |

OpenSSL의 명령줄 옵션(`--openssl-config`, `--tls-cipher-list`, `--use-system-ca`, `--secure-heap` 등)은 Node의 `CheckOptions` 오류를 같은 문장으로 낸다. 설정 파일은 읽지 않는다. 없는 파일은 Node처럼 무시하고, 있는 파일을 주면 crypto를 읽을 때 `ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED`로 실패한다.

**속도.** OpenSSL에 어셈블리가 없고 AES는 `OPENSSL_AES_CONST_TIME`의 상수 시간 구현이다. 비동기 AES를 엔진에 넘기는 이유가 이것이다(12절의 수치). bignum은 32비트 limb이고 `bn_mul_mont` 어셈블리가 없으며 wasm에는 64x64→128 곱셈이 없다. wasm32에서 `SIXTY_FOUR_BIT`로 빌드하면 DH와 RSA가 1.3배 빨라졌지만 OpenSSL 전체의 `BN_ULONG`을 바꾸므로 넣지 않았다.

#### 8.5.7 TLS

TLS의 모드는 연결마다 한 번, 한 곳에서 정한다(`packages/node-layer/src/tls-bridge.ts`의 `tlsModeFor`).

| 상대 | 모드 |
|---|---|
| Unix 소켓, 루프백(`127.0.0.0/8`, `::1`, 그 IPv4 매핑 주소) | 실제 TLS |
| 그 밖의 주소(커널 밖) | 다리 |
| 서버 쪽 | 늘 실제 TLS. 게스트는 루프백과 Unix 소켓에만 묶을 수 있다 |

결정은 클라이언트가 연결된 뒤 처음 쓰거나 읽거나 `start()`할 때 한다. 그래서 커널 밖으로 나가는 바이트는 늘 중계와 그 정책만 지난다.

**실제 TLS는 Node의 것이다.** `bindings/tls-wrap.ts`의 `TLSWrap`은 `src/crypto/crypto_tls.cc`의 상태 기계(Cycle, ClearIn, ClearOut, EncOut, DoWrite, ClientHello 파서)를 옮긴 `StreamBase`이고, OpenSSL(`native/tls.cc`)이 두 메모리 BIO 사이에서 핸드셰이크를 한다. OpenSSL의 콜백(핸드셰이크, 새 세션, 인증서 콜백, ALPN 선택, SNI, OCSP, PSK, keylog, 티켓 키)은 wasm의 `tls` 가져오기로 바인딩에 온다. 인증서 검증은 Node의 기본값 그대로다. 호스트 Node(서버와 클라이언트 양쪽)와 curl과 맞물려 동작한다.

**다리.** 클라이언트 `TLSWrap`이 TCP 핸들 위로 평문을 보내고, 맨 앞에 서버 이름을 담은 한 줄(`\0TLS <이름>\n`)을 붙인다. 중계가 그 줄로 대상을 알고 요청마다 `fetch`를 부른다(9.1절). 다리의 모습은 다음과 같다.

- 핸드셰이크는 곧바로 끝나고 `authorized`는 참이다. 신뢰는 브라우저의 것이다. 게스트의 `ca` 옵션과 루트 인증서는 쓰이지 않는다.
- 피어 인증서는 서버 이름만 담고, 발급자에 "nuriteo browser fetch bridge (no certificate: the browser verified the server)"라고 적는다. 실제 CA를 사칭하지 않는다.
- `getProtocol()`은 `TLSv1.3`, 암호군은 `BROWSER_FETCH_BRIDGE`다. ALPN은 요청에 `http/1.1`이 있을 때만 `http/1.1`이고 아니면 `false`다. 페이지는 ALPN을 협상할 수 없다.
- 클라이언트 인증서, 키 내보내기, 재협상은 `ERR_NODE_LAYER_TLS_NOT_BRIDGED`로 실패한다.

npm은 요청마다 `tls.connect`로 TLS 소켓을 연다(npm 11 소스). Node의 내장 `fetch`(undici)도 같은 `tls.connect`를 거친다. 그래서 다리 하나가 둘을 덮는다.

#### 8.5.8 HTTP/2

`internalBinding('http2')`는 Node가 쓰는 nghttp2 1.71.0 위에 있다. `native/http2.c`가 `src/node_http2.cc`의 nghttp2 쪽이고, `bindings/http2.ts`가 나머지를 메서드 단위로 같은 순서로 옮긴다. 그래서 선 위의 바이트가 호스트 Node와 같다. 손으로 쓴 HTTP/2 상대(원시 프레임, 리터럴 HPACK)가 받은 프레임이 양쪽에서 같다(`test/net/http2.test.ts`의 `http2-wire-*`).

- 세션은 `onread`와 `writev`만 있는 아무 스트림 핸들이나 소비한다. TCP, `js_stream`(일반 Duplex), 실제 TLS를 하는 `tls_wrap` 위에서 고치지 않고 돈다.
- 콜백은 `MakeCallback`의 규칙을 따른다. 콜백 범위 밖이면 `Loop.callback`으로 부르고 매번 틱을 비운다. 바인딩 메서드 안이면 자원의 컨텍스트 프레임에서 부르고, 예외는 바깥 호출이 돌아갈 때 던진다.
- 상태 버퍼는 보통 타입 배열이다. Chrome의 웹 API는 `SharedArrayBuffer` 위의 뷰를 거부하기 때문이다.
- h2c 클라이언트와 서버, 트레일러, 103, 흐름 제어와 역압, `RST_STREAM`, `GOAWAY`, `PING`, `SETTINGS`, `PRIORITY`, `ALTSVC`, `ORIGIN`, 서버 푸시, 호환 API, `respondWithFile`, `PerformanceObserver`의 `http2` 항목, `AsyncLocalStorage`가 동작한다. `@grpc/grpc-js` 1.14.7과 `undici` 8.14.1의 h2c가 호스트 Node와 같은 출력을 낸다(`pnpm test:node-layer-net-packages`).
- TLS 위의 HTTP/2(`createSecureServer`, ALPN `h2`, `allowHTTP1`)는 커널 안의 연결에서만 된다. 바깥 호스트로는 다리가 HTTP/1.1만 넘긴다(14절).

#### 8.5.9 플랫폼 기본값과 Next의 묶음기

Node 프로세스는 자기 환경에 없으면 다음 변수로 시작한다(`src/run-node.ts`, `src/next-bundler.ts`).

| 변수 | 값 | 이유 |
|---|---|---|
| `TURBO_TASKS_AVAILABLE_PARALLELISM` | `2` | WASI용 Turbopack은 작업 스레드를 공유 wasm 메모리 하나에서 돌리고, C 라이브러리의 단일 잠금 할당기 때문에 스레드가 많으면 서로를 기다린다. Next 픽스처(CPU 12개)에서 8개 대신 2개로 첫 페이지가 6.6초에서 3.5초, `next build`가 14.1초에서 6.8초, 탭 최대 메모리가 3.1 GiB에서 2.6 GiB가 됐다. CPU 수로 풀 크기를 정하는 다른 프로그램은 건드리지 않는다. webpack, Vite, npm은 CPU를 적게 보고해도 빨라지지 않았다 |
| `IS_WEBPACK_TEST` | `kernel-default` | Next.js 16의 기본 묶음기 Turbopack은 네이티브 바이너리라 이 런타임에서 로드되지 않는다. Next는 이 변수를 `--webpack`으로 읽는다 |

묶음기 결정은 프로세스가 시작하는 한 곳에서 그 프로세스의 `argv`와 환경으로 내린다. 사용자가 Turbopack을 명시하면(Next CLI의 `--turbopack`이나 `--turbo`, 또는 `TURBOPACK`, `IS_TURBOPACK_TEST`) 기본값을 빼고, 커뮤니티 패키지 `@swissspidy/next-turbopack-wasi`(Turbopack의 WASI 빌드)를 `__INTERNAL_CUSTOM_TURBOPACK_BINDINGS`로 지정한다. Rspack 변수(`NEXT_RSPACK`)도 기본값을 뺀다. 기본값의 값이 `kernel-default`이므로 사용자가 직접 넣은 `IS_WEBPACK_TEST`와 구별되고, 그 값은 건드리지 않는다. Next가 Turbopack을 고른 뒤 넣는 `TURBOPACK`을 개발 서버와 빌드 워커가 물려받으므로 자식도 같은 묶음기를 쓴다. 패키지가 없으면 Next를 시작하기 전에 설치할 한 줄을 알리고 1로 끝난다. 패키지의 Next 마이너 판이 다르면 거부한다. Next 시험이 각 명령이 어느 묶음기를 썼는지 단언하므로, Next가 이 변수들을 읽지 않게 바뀌면 시험이 실패한다.

**npm의 자리.** 게스트에는 Node v26.15.1 배포판의 npm 11.21.3이 들어간다(`src/npm-image.ts`). 프로세스가 uid 1000으로 돌아 `/usr`에 쓸 수 없으므로 npm은 `/home/user/.local/lib/node_modules/npm`에 풀리고 `~/.local/bin`에 `npm`, `npx` 링크가 놓인다. npm의 내장 설정 파일이 `prefix=/home/user/.local`, `audit=false`, `update-notifier=false`를 정한다. 제품은 `PATH` 앞에 `~/.local/bin`을 넣는다.

#### 8.5.10 엔진의 한계

어느 구현을 택해도 남는 한계다. 대응과 남는 차이를 적는다.

| 한계 | 영향 | 대응 |
|---|---|---|
| 엔진이 비동기 컨텍스트를 잇지 않는다 | `AsyncLocalStorage` | 계층이 `then`, `await`, 바인딩 콜백에서 잇는다(8.5.5절) |
| 엔진이 프로미스 수명 사건을 알려 주지 않는다 | `async_hooks`의 프로미스 훅, `v8.promiseHooks` | 훅 등록은 받고 부르지 않는다(`bindings/core.ts`). React 개발 빌드의 비동기 디버그 정보가 빈다 |
| 워커 안에 두 번째 실행 영역(realm)을 만들 수 없다 | `vm` 컨텍스트, `moveMessagePortToContext` | 컨텍스트 객체를 `with`로 이 영역의 스코프 앞에 둔다(`bindings/vm-context.ts`). 최상위 `var`와 함수 선언은 실행 뒤 객체에 옮긴다. webpack이 파서마다 컨텍스트를 만들므로 이것으로 충분하다. 격리는 없다 |
| 모듈을 동기로 연결할 수 없다 | 아직 연결되지 않은 ES 모듈의 `require()` | 계층이 직접 평가한다(8.5.4절) |
| 마이크로태스크 큐를 동기로 비울 수 없다 | 프로미스 작업 안에서 예약한 `nextTick`의 순서 | 같은 차례에 만료된 타이머 사이에서는 Node와 같다. Next의 Cache Components가 페이지 두 개를 함께 미리 렌더링할 때 이 순서에 기댄다 |
| 프로미스 상태와 프록시 대상을 JS에서 읽을 수 없다 | `util.inspect` 출력 | 받아들인다 |
| 워커 안에 인스펙터와 힙 API가 없다 | `inspector`, 힙 스냅샷, `v8.*` | 자리만 둔다 |

### 8.6 네이티브 패키지는 wasm 판으로 바꾼다

`process.arch`가 `wasm32`이면 npm이 wasm 바인딩을 스스로 고르지만, 그렇지 않은 패키지가 있다(P6). 대체표(`packages/module-loader/src/substitution/table.ts`)는 데이터 파일이고 모듈 해석 단계에서 적용된다. 해석이 한 곳(`Resolver`)에서 일어나므로 적용 지점도 한 곳이다. npm에는 전역 별칭 설정이 없어 이 방식을 쓴다.

| 패키지 | 문제 | 대체 |
|---|---|---|
| `lightningcss` | wasm 대체 경로가 없다. Vite 8이 CSS 압축에, Tailwind 4가 로드할 때 쓴다 | `lightningcss-wasm`(아무 판) |
| `esbuild` | `wasm32`에서 설치 스크립트가 실패해 `npm install` 전체가 실패한다. Vite 5~7과 tsx가 해당한다 | `esbuild-wasm`(같은 판) |
| `rollup` 4 이상 | 네이티브 바인딩을 찾지 못한다 | `@rollup/wasm-node`(같은 판) |
| `@swc/core` | wasm 대체 전에 네이티브를 먼저 불러 실패한다 | `@swc/wasm` |

대체 패키지가 디스크에 없으면 해석이 `ERR_VK_SUBSTITUTE_NOT_INSTALLED`로 실패하고, 메시지가 설치 명령으로 끝난다. 대체 패키지를 두는 방법(프로젝트 의존성, npm `overrides` 별칭, 미리 설치한 트리)은 `packages/module-loader/README.md`에 있다. 설치 스크립트가 실패하는 esbuild는 `overrides` 별칭만 막을 수 있다. 별칭으로 원래 이름 아래 설치된 대체 패키지(`node_modules/esbuild`의 `name`이 `esbuild-wasm`)는 그대로 쓴다. Nuxt와 Angular는 esbuild와 Rollup에 직접 의존하므로 둘 다 별칭이 있어야 설치된다(`tests/fixtures/nuxt-app/README.md`).

### 8.7 `worker_threads`와 `node:wasi`

Rolldown의 wasm 바인딩이 Chrome에서 로드되고, `vite build`가 호스트 Node와 바이트 단위로 같은 결과를 낸다(`pnpm test:module-loader-vite`).

- **워커 스레드는 같은 프로세스의 태스크다.** 스레드마다 Node 계층을 하나 더 띄운 프로세스 워커가 있고, 커널에서는 자기 태스크와 채널을 갖는다. pid, 디스크립터 표, 현재 디렉터리는 프로세스와 같다. 프로세스 워커의 CSP가 중첩 워커의 스크립트를 막으므로 커널 호스트가 스레드 워커를 만든다. 스레드는 `exit`로 끝나고, 프로세스의 `exit_group`은 모든 스레드를 끝낸다.
- **메시지 포트는 엔진의 포트다.** Node의 `MessagePort`는 엔진의 포트에 Node의 프로토타입을 씌운 것이다. 그래서 `SharedArrayBuffer`, 공유 `WebAssembly.Memory`, `WebAssembly.Module`, 포트가 Node처럼 전송된다. 전송 목록 규칙도 Node를 따른다.
- **스레드의 마지막 메시지는 `fin`이다.** 엔진은 포트 하나 안에서만 순서를 지킨다. 스레드가 끝날 때 종료 코드는 자기 포트로, 맨 `fin`은 가진 다른 모든 포트로 보낸다. 부모는 그것을 다 받은 뒤 `exit`를 낸다. 같은 스레드 안의 `close`도 그 전에 보낸 메시지 뒤에 온다.
- **포트마다 공유 메모리 받은편지함이 있다.** `Atomics.wait`에 멈춘 워커는 엔진의 메시지를 받지 못한다. 그래서 전송할 것이 없는 메시지는 V8 직렬화 형식(`internalBinding('serdes')`)으로 받는 쪽의 받은편지함에 넣는다(`bindings/port-inbox.ts`). `receiveMessageOnPort`가 이를 동기로 읽는다. tinypool과 Piscina가 이 방식으로 작업을 받는다. `ArrayBuffer`만 옮기는 메시지도 받은편지함으로 간다. 바이트가 복사본을 싣고 보내는 쪽의 버퍼는 떼어 내므로, 양쪽에서 보이는 것은 전송과 같다(Angular 빌드가 파일 바이트를 Piscina 워커로 옮긴다). 포트를 옮기는 메시지는 엔진으로만 가므로 `Atomics.wait`에 멈춘 워커에 닿지 않는다(14절).
- **Turbopack의 로더 워커는 주 스레드의 바인딩을 쓴다.** `@swissspidy/next-turbopack-wasi`는 `require`할 때마다 WASI 인스턴스(메모리와 정적 상태)를 따로 만든다. Turbopack은 로더(PostCSS, `turbopack.rules`)를 워커 스레드에서 돌리며 워커가 바인딩을 다시 불러 `workerCreated`, `recvTaskMessageInWorker`, `sendTaskMessage`를 부르는데, 네이티브 바인딩과 달리 이 호출이 주 스레드의 Turbopack이 아닌 빈 인스턴스로 가서 작업이 오지 않는다. 호스트 Node에서도 같다. 계층은 이 바인딩을 쓰는 프로세스에서 `worker_threads.Worker`를 감싸, 바인딩 경로를 대리 모듈로 바꾸고 호출을 워커의 포트로 주 스레드에 넘긴다(`turbopack-loader-bridge.ts`, `pnpm test:turbopack-loader-bridge-chrome`).
- **`node:wasi`는 uvwasi를 커널 시스템 콜 위로 옮긴 TypeScript다**(`packages/process-runtime/src/wasi/preview1.ts`, Node 쪽 인자 변환은 `bindings/wasi.ts`). 경로 샌드박스와 오류 번호 변환을 포함한다. wasm 실행기도 같은 구현을 쓴다.
- **공유 메모리의 비용은 예약이다.** Rolldown은 초기 1 GiB, 최대 4 GiB인 공유 메모리를 만든다. Chrome에서 건드리지 않은 메모리는 약 1 MB만 상주하고, 건드린 만큼 상주한다. 한 워커에 124개까지 공존했다. 크기는 바인딩 로더에 고정되어 있고 바꾸는 환경 변수가 없다.

### 8.8 셸

`sh`는 POSIX 셸이고 `bash`는 같은 셸의 bash 모드다(`packages/process-runtime/src/shell/`). 파서는 here-document와 별칭을 지원한다. 대화형 셸은 줄 편집(emacs 방식, 기록, 탭 완성)과 작업 제어(프로세스 그룹, `^Z`, `fg`, `bg`)를 갖는다. 기대값은 Debian bookworm의 dash 0.5.12와 bash 5.2에서 기록한다.

시그널은 dash와 bash의 규칙대로 받는다(`packages/process-runtime/test/signals.test.ts`).

- **`sh -c`와 스크립트.** dash처럼 `SIGINT`를 잡아 두고 포그라운드 자식이 끝나기를 기다린 뒤 `SIGINT`로 죽는다. 표준 입력에서 명령을 읽는 `sh`는 잡지 않는다. `( )`, 명령 치환, 파이프라인의 각 단계도 같다. 셸 안에서 도는 하위 셸이든 자식 셸 프로세스든 같다.
- **`bash`.** 비대화형 bash는 기다린 뒤 자식이 `SIGINT`로 죽었을 때만 죽는다(wait-and-cooperative-exit). 자식이 신호를 잡고 정상 종료하면 다음 명령으로 간다. 명령 치환은 예외로, 끝난 뒤 bash가 죽는다. `SIGQUIT`는 자신만 무시하고 자식에게는 기본 동작으로 넘긴다.
- **트랩.** 부모가 `trap 'cmd' INT`를 걸면 dash의 하위 셸은 `SIGINT`가 기본 동작이라 곧바로 끝나고, 부모의 트랩이 그 뒤에 한 번 돈다. bash의 하위 셸은 자식을 기다린다. `trap '' INT`로 무시한 신호는 하위 셸과 자식에서도 무시된다. 시작할 때 무시된 신호는 비대화형 셸에서 트랩으로 바꿀 수 없다.
- **비동기 목록.** 작업 제어가 없으면 `SIGINT`와 `SIGQUIT`를 무시한다. dash는 그 자식도 무시하고, bash는 복합 명령이 실행하는 자식을 기본 동작으로 되돌린다. `wait`는 트랩이 걸린 신호에 128+N으로 돌아온다.
- **내장 명령만 도는 루프.** 시스템 콜이 없어도 셸이 매 반복과 매 파이프라인 앞에서 신호 칸을 확인하므로 `while :; do :; done`도 `SIGINT`로 끝난다.
- **대화형 셸의 보고.** 포그라운드 작업이 `SIGINT`로 죽었을 때만 줄을 바꾼다. 신호를 잡고 130으로 끝난 작업에는 줄을 바꾸지 않는다. 그 밖의 신호는 bash처럼 `Killed`, `Terminated`, `Segmentation fault` 따위를 출력하고 `SIGPIPE`는 출력하지 않는다. 프로그램이 코어를 남겼어도 `(core dumped)`는 붙이지 않는다. 백그라운드 작업은 `Done`, `Exit N`, 신호 이름으로 보고한다.
- **터미널 설정과 행업.** 대화형 셸은 줄을 읽기 전마다 지금의 터미널 설정을 저장한다(readline과 같다). 정상으로 끝난 포그라운드 작업이 바꾼 설정은 셸의 설정이 되고, 멈추거나 시그널로 죽은 작업 뒤에는 셸의 설정을 되돌린다(bash의 `wait_for`와 같다). 그래서 `stty tostop`이 다음 줄에도 남는다. 터미널이 끊기면 셸은 bash 5.2처럼 한다. 프롬프트에서 끊기면 모든 작업에 `SIGHUP`을 보내고 멈춘 작업에는 `SIGCONT`도 보낸다. 명령이 도는 중에 끊기면 실행 중인 백그라운드 작업은 건드리지 않는다. 어느 쪽이든 멈춘 작업에는 `SIGTERM`과 `SIGCONT`를 보내고, `EXIT` 트랩을 돌린 뒤 `SIGHUP`으로 죽는다. 커널은 Linux처럼 세션 리더가 끊긴 터미널의 포그라운드 그룹을 기억했다가, 리더가 끝날 때 그 그룹에 `SIGHUP`과 `SIGCONT`를 보낸다(`tty_old_pgrp`, 대조 스크립트 `pty_hangup_jobs`). bash는 Debian bookworm의 `script`로 띄운 pty에서 같은 순서로 대조했다(2026-12-13, 실측). 비대화형 셸의 `set -m`은 아직 작업 제어를 켜지 않는다. dash와 bash는 켠다.

### 8.9 코어 유틸리티

코어 유틸리티는 Node를 띄우지 않는 보통 프로그램이다. 시스템 콜 클라이언트 위에서 바로 돌므로 시작 비용이 작다(12절). 표는 `packages/process-runtime/src/coreutils/registry.ts`의 `UTILITIES`이고, 각 유틸리티가 `/bin`과 `/usr/bin`에 놓인다.

| 묶음 | 유틸리티 |
|---|---|
| 파일 | `basename`, `chmod`, `cp`, `df`, `dirname`, `du`, `gunzip`, `gzip`, `ln`, `ls`, `mkdir`, `mktemp`, `mv`, `pwd`, `readlink`, `realpath`, `rm`, `rmdir`, `stat`, `tar`, `touch`, `zcat` |
| 검색 | `grep`, `sed`, `find`, `xargs`, `cmp`, `diff` |
| 텍스트 | `cat`, `echo`, `printf`, `test`, `[`, `head`, `tail`, `wc`, `seq`, `tr`, `cut`, `uniq`, `tee`, `yes`, `sort` |
| 시스템 | `true`, `false`, `printenv`, `which`, `sleep`, `date`, `uname`, `id`, `whoami`, `hostname`, `nproc`, `clear`, `tput`, `kill`, `ps`, `md5sum`, `sha1sum`, `sha256sum` |

동작의 기준은 GNU coreutils와 Debian bookworm이다. `packages/process-runtime/test/conformance/generate.ts`가 `debian:bookworm-slim` 컨테이너에서 기대값을 기록하고, 시험이 커널 위의 결과와 대조한다(13.1절). 오류 메시지는 GNU처럼 `argv[0]`으로 자기 이름을 댄다.

**`gzip`, `gunzip`, `zcat`, `tar`.** 풀기는 직접 쓴 스트리밍 inflate(`coreutils/lib/gzip-format.ts`)로 하여 멤버 끝, CRC, 길이를 GNU gzip처럼 검사한다. 압축은 이미 의존성인 fflate의 DEFLATE를 쓴다. `tar`는 ustar 헤더와 긴 이름용 pax 헤더로 쓰고, ustar, pax, GNU 긴 이름, old GNU, v7 헤더를 읽는다. GNU tar의 기본값처럼, 멤버 이름과 하드 링크 대상에서 마지막 `..`까지와 앞의 `/`를 뗀다. 풀 때는 이름에 `..`가 든 멤버를 거부하고, 위나 밖을 가리키는 심볼릭 링크는 끝에 만든다. 그래서 뒤의 멤버가 그 링크를 통해 밖에 쓰지 못한다. `-j`, `-J`, `--zstd`는 해당 압축 프로그램이 없는 Debian과 같은 오류로 끝난다. 장치 파일과 FIFO는 커널에 `mknodat`이 없어 `Operation not permitted`로 건너뛴다. `--append`, `--update`, `--delete`, `--concatenate`는 구현하지 않았다고 말한다. 기대값은 GNU tar 1.34에서 기록한다(`packages/process-runtime/test/conformance/cases/u-tar.ts`, `u-gzip.ts`).

## 9. 네트워크와 미리보기

### 9.1 소켓과 바깥 연결

루프백과 Unix 소켓은 커널 안에서 끝난다(6.6절). 루프백 주소는 반드시 커널 소켓으로 간다. 커널 밖으로 나가는 연결은 커널 워커의 중계(`packages/browser-host/src/net/fetch-relay.ts`의 `FetchRelay`)가 받는다. 브라우저는 임의의 TCP 연결을 열 수 없으므로, 중계는 HTTP/1.1 요청을 읽어 요청마다 `fetch`를 부른다.

운영자가 네트워크 게이트웨이를 켜면 진짜 주소로의 TCP와 UDP는 `GatewayRelay`가 받아 Core로 보낸다. 합성 주소(아래)로의 연결은 그대로 `FetchRelay`로 간다. 게이트웨이는 기본으로 꺼져 있다. 구조, 정책, 위협 모델은 [네트워크 설계](network.md)에 있다.

**바깥 HTTP가 `fetch` 대체가 아니라 바이트 다리인 이유.** npm은 요청마다 `tls.connect`로 실제 TLS 소켓을 연다. 그래서 Node의 `https`를 `fetch`로 바꾸는 방식은 npm을 덮지 못한다. 게스트가 보는 것은 소켓이고, 그 소켓의 바이트가 커널 워커에서 `fetch`가 된다. 이 방식은 P7 실험으로 확인했다. 실제 npm 11이 `vite@8`과 React를 중계 서버 없이 설치했고, 모든 요청을 Chrome의 `fetch`가 했으며, 결과 `node_modules`와 `package-lock.json`이 일반 설치와 바이트 단위로 같았다(프로젝트 9개 비교).

**요청과 응답.**

- 중계는 llhttp(`node-native.wasm`)로 요청을 읽는다. 대상은 TLS 서버 이름이나 `Host` 헤더의 이름이다.
- 요청 헤더는 CORS 안전 목록(`accept`, `accept-language`, `content-language`, 단순 `content-type`, `range`)만 보내고 합계 1024바이트까지다. 안전 목록 밖의 헤더(`user-agent`, `npm-*`, `pacote-*`, `if-none-match` 등)는 사전 요청을 부르고, `registry.npmjs.org`는 `OPTIONS`에 404로 답하므로 요청이 실패한다. 자격 증명(`authorization`, `proxy-authorization`, `npm-otp`)과 금지 헤더(`cookie` 등)는 뗀다. 페이지의 스크립트는 금지 헤더(`User-Agent` 포함)를 정할 수 없다.
- `fetch`는 `mode: "cors"`, `credentials: "omit"`, `referrerPolicy: "no-referrer"`, `cache: "no-store"`, `redirect: "follow"`로 부른다. 브라우저는 리디렉션을 스스로 따라가고, 스크립트가 미리 거부할 수 없다. 그래서 최종 URL이 정책에 맞지 않으면 응답을 넘기지 않고 403으로 답한다. 리디렉션된 요청 자체는 이미 나간 뒤다.
- 응답에서 `content-encoding`, `content-length`, `transfer-encoding`, `connection`, `keep-alive`, `set-cookie`, `set-cookie2`를 뗀다. 연결이 유지되면 청크로 다시 묶고, 아니면 연결을 닫아 끝을 알린다. 응답은 모으지 않고 흘려보낸다. npm은 설치에서 전체 메타데이터를 받도록 고정되어 있어 작은 프로젝트에서도 수십 MB를 받는다.
- 레지스트리의 타르볼은 `content-encoding` 없이 오므로 무결성 검사가 맞는다. 인코딩을 붙여 보내는 서버의 압축 파일은 풀린 채 도착해 무결성이 깨진다.
- 요청 본문은 32 MiB까지 모아 보낸다. 넘으면 413이다. Chrome은 HTTP/1.1 서버로의 스트리밍 업로드를 하지 못한다.
- 연결 유지가 필요하다. P7에서 요청 254개 중 163개가 연결을 재사용했다.
- 브라우저가 막은 요청은 연결을 끊지 않고 이유를 담은 JSON 본문과 403, 502, 504로 답한다. 연결을 끊으면 npm이 71초 동안 재시도했고, 403과 JSON 오류로 답하면 0.42초 만에 URL과 함께 실패했다. 거부와 실패는 `onNetEvent`로 페이지에 알린다.

**정책.** 정책은 데이터와 순수 함수다(`packages/browser-host/src/net/relay-policy.ts`). 임베더가 `KernelWorkerClient.boot`에 `network: { native, policy }`를 주지 않으면 중계가 없다. `KernelWorkbench.open`은 늘 중계를 켜고, 정책을 주지 않으면 `DEFAULT_POLICY`를 쓴다. Studio의 런타임 프레임은 정책을 주지 않으므로 Studio의 커널은 기본 정책으로 돈다.

| 항목 | 기본값 |
|---|---|
| 허용 호스트 | `registry.npmjs.org`(`GET`, `HEAD`), Google Fonts(`GOOGLE_FONTS`) |
| Google Fonts 규칙(`HostRule`) | `fonts.googleapis.com`은 `/css2` 경로, `fonts.gstatic.com`은 `/s/` 아래 경로만. 둘 다 https 443 포트의 `GET`만 |
| 헤더 제한 시간 | 120초 |
| 요청 본문 상한 | 32 MiB |
| 사설망 | 거부(`allowPrivateNetwork: false`) |

Google Fonts는 create-next-app 템플릿의 `next/font/google`이 개발 서버와 빌드에서 받기 때문에 허용한다. 사용자의 브라우저가 Google에 연결하므로, 끄려면 `policy: { allow: ["registry.npmjs.org"] }`를 준다. 규칙의 호스트는 적힌 그대로(소문자, 끝 점 없음) 맞아야 한다. 요청 대상에 사용자 이름이나 비밀번호가 있으면 400이다. 페이지의 사이트(호스트의 마지막 두 레이블), 루프백, 사설망, 링크 로컬, `*.localhost`는 허용 목록에 있어도 거부한다. CORS가 없는 호스트는 `serverRelay`(대상 URL을 붙이는 임베더의 끝점)로 보낼 수 있다.

**합성 DNS.** 실행기 공유 데이터에 `network: "bridge"`가 있으면(`KernelWorkbench`가 그렇게 한다) DNS가 필요한 이름이 `198.18.0.0/15`와 `fd6e:7572:6974:6f00::/64`의 주소를 받는다. 주소는 이름의 FNV-1a 해시다(`packages/node-layer/src/bindings/cares.ts`). 중계는 주소가 아니라 TLS 서버 이름이나 `Host` 헤더로 대상을 찾으므로 주소표가 필요 없다. 역조회는 프로세스마다 최근 4096개를 기억한다. 공유 데이터가 없으면 DNS는 오프라인으로 답한다.

**레지스트리 CDN의 캐시.** `registry.npmjs.org`의 CDN은 `Origin` 값으로 캐시를 나눈다. 처음 보는 출처의 요청은 캐시를 놓쳐 약 250~300 ms가 걸리고, 같은 출처의 두 번째 요청부터는 약 17~50 ms였다(2026-12, curl과 Chrome의 `cf-cache-status`). npm의 의존성 해석은 요청을 차례로 하므로 이 차이가 설치 시간에 그대로 쌓인다. 제품의 런타임 출처는 프로젝트마다 달라 이 캐시를 나누지 못한다(추론). 타르볼은 9.4절의 공유 패키지 캐시가 프로젝트 사이에 나눈다.

### 9.2 미리보기 경로

미리보기는 게스트 HTTP 서버의 응답을 iframe 문서로 보인다. 브라우저가 미리보기 출처에 보내는 요청을 그 출처의 서비스 워커가 가로채 커널 소켓으로 옮긴다(`packages/browser-host/src/preview/service-worker.ts`의 `servePreview`).

- **넷 포트.** 커널 워커의 `net` 명령이 제어용 `MessagePort`를 받는다(`packages/browser-host/src/net/inbound.ts`). `only` 포트를 주면 그 넷 포트는 그 게스트 포트의 리스너에만 연결되고 그 포트의 사건만 받는다. 연결마다 `MessagePort`를 하나 따로 쓰고 바이트는 옮겨지는 `ArrayBuffer`로 간다.
- **흐름 제어.** 바이트 단위 신용이다. 읽는 쪽은 4 MiB를, 커널 워커는 중계 버퍼와 같은 256 KiB를 내준다(`net/wire.ts`). 읽지 않는 페이지는 게스트의 `write`를 멈추고, 읽지 않는 게스트는 올리는 쪽을 멈춘다. 공유 링 버퍼는 택하지 않았다. 서비스 워커는 커널 워커와 같은 에이전트 클러스터에 있지 않다(추론). 메시지 방식은 작은 응답에서 호스트 Chrome이 호스트 Node를 부를 때와 차이가 측정되지 않았다(`pnpm bench:preview-chrome`).
- **HTTP.** 서비스 워커가 HTTP/1.1을 직접 쓴다(`net/http1.ts`, `net/guest-http.ts`). 응답 문법만 해석하므로 평문 HTTP에는 llhttp가 든 `node-native.wasm`(4.5 MB)을 싣지 않는다. 이 모듈은 아래의 TLS가 필요할 때만 받는다. 포트마다 유휴 연결을 16개까지 재사용한다. 재사용한 연결을 게스트가 응답 없이 닫았으면(FIN이든 RST든) 새 연결로 한 번 다시 보낸다. 게스트가 보는 `Host`는 `localhost:<포트>`다. `Origin`과 `Referer`는 `localhost:<포트>`로 바꾸고, 안전하지 않은 메서드에는 `Origin`을 붙인다. 서비스 워커에는 요청의 `Origin`이 보이지 않기 때문이다. `Location`이 `localhost:<포트>`를 가리키면 미리보기 출처로 되돌린다. `accept-encoding`은 뗀다. HTML에는 `<head>`를 찾을 때까지만 바이트를 붙들었다가 스크립트를 넣고 나머지는 그대로 흘려보낸다. 그래서 스트리밍 렌더링이 도착하는 대로 보이고 문자 집합도 게스트가 보낸 그대로다. `X-Frame-Options`와 CSP의 `frame-ancestors`는 뗀다. 창은 브라우저 탭을 대신하는데 helmet의 기본값만으로도 Chrome이 페이지를 막기 때문이다. CSP에 nonce가 있으면 넣는 스크립트에 붙인다. `Accept-Language`도 서비스 워커에 보이지 않으므로 요청에 없으면 `navigator.languages`로 만든다.
- **게스트의 HTTPS 서버.** 평문을 말한 적이 없는 포트가 평문 요청에 아무 응답 없이 닫거나 리셋하고 본문을 다시 보낼 수 있으면, 한 번 TLS로 다시 시도하고 그 뒤로 그 포트에는 TLS로 말한다(`net/guest-http.ts`, `net/tls-client.ts`). TLS는 게스트와 같은 OpenSSL이고 ALPN은 `http/1.1`이다. 이 연결은 인증서를 검증하지 않는다. 연결이 탭 안(서비스 워커, 커널 워커, 게스트 소켓)에서만 오가서 그 사이에 설 네트워크가 없고, 게스트 자신의 인증서를 보증할 수 있는 것은 게스트 밖에 없기 때문이다. 이 코드베이스에서 인증서 검증을 끄는 곳은 여기뿐이다. 서비스 워커가 이 일을 하려면 `tlsModule`로 `node-native.wasm`을 받아야 한다(10.4절).
- **WebSocket.** 서비스 워커는 WebSocket을 가로챌 수 없고, Vite의 HMR은 WebSocket을 쓴다. 미리보기 문서에 넣는 `preview/client.ts`가 `WebSocket`을 바꾼다. 미리보기 출처나 `localhost:<포트>`를 향한 소켓만 커널로 보내고 나머지는 원래 `WebSocket`이 연다(`net/guest-websocket.ts`). `pagehide`에서 브라우저처럼 1001로 닫는다. 닫지 않으면 다시 연 페이지의 오류를 Vite가 죽은 클라이언트로 보낸다. 미리보기가 만든 워커 안의 소켓은 덮지 못한다. 쿠키 스크립트와 함께 넣는 고전 스크립트가 `WebSocket`을 먼저 미루는 판으로 바꾼다. 페이지의 인라인 스크립트가 모듈 스크립트인 `client.ts`보다 먼저 소켓을 열 수 있기 때문이다(SvelteKit의 부팅 스크립트가 Vite 클라이언트를 곧바로 가져온다). 미룬 소켓은 덮개가 준비되면 커널로 열린다. 핸드셰이크의 `Cookie`는 문서가 서비스 워커의 쿠키 통에 물어 `fetch`와 같은 규칙으로 싣는다.
- **출처.** 포트마다 출처가 따로 있다. 실험 하네스는 `p<포트>.preview.localhost`, 제품은 `r-<서명>-p<포트>`를 쓰고, 둘 다 `previewPortOf`가 읽는다.
- **수명.** 리스너가 없거나 답하기 전에 닫히면(Vite는 시작할 때 포트를 열었다 닫는다) 내비게이션은 "port N에서 듣는 서버가 없다" 페이지가 된다. 그 페이지는 포트 사건이 오면 다시 읽는다. 리스너가 이미 있는데 지난 시도가 실패했으면 같은 주소에 한해 250 ms에서 8초까지 간격을 두 배씩 늘려 다시 읽는다(`preview/client.ts`). 게스트의 페이지가 한 번 뜨거나 주소가 바뀌면 간격은 처음으로 돌아간다. 서비스 워커가 다시 시작되면 문서에 넷 포트를 다시 청한다. 문서가 없으면 연결 페이지가 넷 포트를 건넨 뒤 다시 읽는다. 넷 포트를 청하는 중에 새 포트가 도착하면 가장 새 포트로 연결한다.

### 9.3 미리보기의 쿠키

서비스 워커는 요청의 `Cookie`를 읽지 못하고, 자기가 만든 응답의 `Set-Cookie`는 브라우저가 저장하지 않는다. 그래서 미리보기 출처마다 서비스 워커가 쿠키 통을 둔다(`packages/browser-host/src/preview/cookie-jar.ts`). 게스트 응답의 `Set-Cookie`를 저장하고 브라우저에는 넘기지 않으며, 게스트로 보내는 요청마다 `Cookie`를 쓴다.

- **규칙.** Chrome이 `http://localhost`에 적용하는 RFC 6265bis다. `Domain`은 게스트가 본 호스트 `localhost`여야 하고 그래도 호스트 전용이다. 다른 값이면 버린다. `Path`의 기본값은 요청의 디렉터리이고, `Max-Age`가 `Expires`보다 앞서고, 수명은 400일까지다. `Secure`는 받고 보낸다. `SameSite=None`은 `Secure`가 있어야 하고, 다른 사이트의 문서가 시작한 요청에는 `Strict`를 싣지 않으며 `Lax`는 GET 내비게이션에만 싣는다. `__Secure-`, `__Host-` 접두어를 지킨다.
- **페이지 스크립트.** `HttpOnly`가 아닌 쿠키만 보인다. 문서마다 넣는 고전 스크립트(`/__vk_preview/cookie.js`, 서비스 워커가 그 순간의 쿠키를 담아 답한다)가 `document.cookie`를 이 통의 사본으로 바꾼다. 페이지의 `fetch`와 XHR 응답은 사본을 새로 실어 오고(응답 헤더 `x-vk-preview-cookies`), 페이지가 쓴 쿠키는 메시지로 가서 다음 같은 출처 요청에 실린다. Chrome은 동기 XHR을 서비스 워커로 보내지 않으므로 동기 조회는 쓰지 않는다.
- **저장.** 통은 미리보기 출처의 IndexedDB에 있어 서비스 워커가 다시 시작되어도 남는다. 수명은 만료 시각이나 그 출처 저장소가 지워질 때까지이고, 세션 쿠키도 브라우저를 닫는다고 지워지지 않는다.
- **격리.** 통은 미리보기 출처(프로젝트와 포트마다 서명된 이름)마다 따로이고 브라우저의 쿠키 통은 쓰지 않는다. 그래서 다른 포트나 프로젝트의 쿠키가 섞이지 않고, 게스트의 쿠키는 앱 출처에도, 미리보기 출처의 바깥 네트워크 요청에도 실리지 않는다. 앱의 쿠키는 다른 사이트의 것이고 서비스 워커가 요청의 `Cookie`를 볼 수 없으므로 게스트에 닿지 않는다(`pnpm test:preview-chrome`).

### 9.4 공유 패키지 캐시

런타임 출처가 프로젝트마다 다르므로 그 출처의 저장소(OPFS, IndexedDB, Cache Storage)와 그 안의 npm 캐시(`~/.npm/_cacache`)도 프로젝트마다 따로다. 중계는 `cache: "no-store"`로 받는다. 그래서 같은 템플릿의 두 번째 프로젝트도 모든 타르볼을 레지스트리에서 다시 받았다. 공유 패키지 캐시는 이 브라우저 프로필에서 연 프로젝트들이 레지스트리 타르볼을 나누게 한다. 브라우저의 HTTP 캐시는 쓰지 않았다. 크기와 지우기를 제어할 수 없고, 출처마다 다른 사이트인 `*.localhost`에서는 프로젝트 사이에 나뉘지 않으며, Playwright가 요청을 가로채면 꺼져 시험으로 보이지 못한다.

**구조.** 앱 페이지가 `pkg-cache.<런타임 도메인>`의 숨은 iframe(`/kernel-runtime/package-cache.html`)을 하나 둔다(`apps/web/src/runtime/kernel/package-cache-frame.ts`). 이 출처에는 캐시 자신의 스크립트(`package-cache-main.ts`, 핵심은 `packages/browser-host/src/net/package-cache-service.ts`)만 있다. `k-` 이름표가 아니므로 어떤 프로젝트의 런타임 출처도 될 수 없다.

- 앱이 넣으므로 저장소 분할 열쇠는 (앱 사이트, 캐시 출처)다. 이 프로필에서 연 모든 프로젝트가 같은 IndexedDB를 본다.
- 문서의 헤더는 CSP `default-src 'none'; script-src 'self'; connect-src https://registry.npmjs.org; frame-ancestors <앱 출처>; base-uri 'none'; form-action 'none'`, `Cache-Control: no-store`, COEP `require-corp`, CORP `cross-origin`이다(`package-cache-origin.ts`). 캐시 호스트는 이 문서와 `/kernel-runtime/<revision>/package-cache.js`만 주고 나머지는 404다. 런타임 출처와 같은 와일드카드로 덮이므로 운영자 설정이 늘지 않는다.
- 앱은 준비 메시지를 받은 뒤 제어 포트를 하나 넘긴다. 커널마다 제어 포트로 새 포트를 붙이고(`attach`), 그 반대쪽을 `boot` 요청과 함께 런타임 프레임에 옮긴다. 런타임 프레임은 커널 워커의 `boot`에, 커널 워커는 중계에 넘긴다. 캐시 문서가 문서를 읽은 뒤 2초 안에(전체 10초 안에) 준비를 알리지 않으면 앱은 캐시 없이 부팅한다.

**키와 흐름.**

- 담는 것은 `registry.npmjs.org`의 https 기본 포트, 자격 증명과 쿼리와 조각이 없는 `/<이름>/-/<파일>.tgz`(범위 이름 포함)뿐이다. 키는 URL의 직렬화다. 그래서 같은 요청의 다른 표기가 한 항목이 되고, 키는 늘 캐시가 받은 URL을 가리킨다(`tarballKey`, `packages/browser-host/src/net/package-cache.ts`).
- 중계는 서버 중계를 거치지 않는 `GET`을 보내기 전에 캐시에 묻는다(`PackageCacheClient`). 타르볼이 아닌 URL은 묻지 않는다. 캐시는 저장한 것을 주거나, 없으면 그 URL을 스스로 받는다(`credentials: "omit"`, `redirect: "error"`, `cache: "no-store"`). 200이고 64 MiB 이하인 본문만 sha512 무결성과 함께 저장한다. 같은 키를 동시에 청하면 받기 하나를 나눈다.
- 커널 쪽은 받은 바이트의 sha512를 다시 계산한다. 캐시가 붙인 무결성과 다르면 npm에 넘기지 않고 `suspect`로 알린 뒤 직접 받는다. 캐시가 놓치거나, 헤더 시간 제한(120초) 안에 답하지 않거나, 포트가 닫혀도 중계는 원래대로 자기 `fetch`로 받는다. 캐시에서 온 응답은 `200`과 `content-type: application/octet-stream`이고, 중계의 `fetched` 사건에 `cache: "hit"` 또는 `"stored"`가 붙는다.
- npm은 이 바이트를 잠금 파일이나 패킷먼트의 `integrity`로 다시 검사한다. 패킷먼트(메타데이터)는 담지 않는다. 판이 바뀌므로 신선도를 따로 다뤄야 하고, npm이 프로젝트마다 자기 캐시로 다시 검사한다.

**위협 모델.** 11.1절의 가정(게스트가 런타임 프레임의 JS를 전부 실행한다) 위에서 본다.

- **캐시 오염.** 저장소에 쓰는 코드는 캐시 출처의 스크립트뿐이고, 그 스크립트는 키인 URL을 스스로 받는다. 커널 포트로 받는 메시지는 `get`과 `suspect`뿐이고 넣기는 없다. 그래서 뚫린 프로젝트도 어느 공개 타르볼이 캐시될지는 고를 수 있지만 키 아래의 바이트는 고르지 못한다. `suspect`는 캐시가 저장된 바이트를 스스로 다시 계산해 손상된 항목만 지우므로, 거짓 신고로 남의 항목을 지우지도 못한다. 믿는 것은 레지스트리의 HTTPS와 npm의 무결성 검사이고, 캐시가 없을 때와 같다.
- **프로젝트 사이 유출.** 캐시에 드는 것은 자격 증명 없이 받은 공개 레지스트리 타르볼뿐이다. 중계가 `authorization`을 떼고, 캐시 문서는 레지스트리 하나에만 연결한다. 커널 포트에는 목록, 크기, 지우기가 없다. 남는 것은 있는지 없는지다. 프로젝트가 어떤 판을 청해 바로 오면, 이 프로필의 다른 프로젝트가 그 공개 판을 설치했다고 알 수 있다(11.2절).
- **다른 출처와 사이트에서.** `frame-ancestors`가 앱만 허락하고 캐시 스크립트도 부모가 앱 하나뿐인지(`ancestorOrigins`) 본다. 다른 최상위 사이트에서 열리면 분할 열쇠가 달라 빈 캐시다. 런타임 출처는 운영 도메인에서 캐시와 같은 사이트지만 다른 출처라 그 IndexedDB에 닿지 못하고, 런타임 프레임의 CSP(`default-src 'none'`)가 캐시 문서를 넣는 것도 막는다.
- **용량.** 항목 하나 64 MiB, 전체 2 GiB이고, 넘치면 가장 오래 쓰지 않은 항목부터 지운다. 악성 프로젝트가 공개 타르볼을 많이 청해 다른 항목을 밀어낼 수 있지만 결과는 느린 설치다. 캐시 출처의 저장소는 프로젝트 출처들과 따로 할당량을 받는다.
- **지우기.** 앱의 제어 포트로만 지운다(10.6절의 "패키지 캐시 지우기").

**서버 쪽 캐시를 택하지 않은 이유.** 설치 요청은 Core를 지나지 않고 브라우저에서 레지스트리로 간다(9.1절). `crates/nuriteo-server/src/registry_gateway`는 관리자가 등록한 레지스트리 연결과 메타데이터 확인을 맡고 타르볼 경로가 없다. 서버 캐시는 사용자와 기기 사이에도 나누지만, 모든 설치 바이트가 Core를 지나 운영자의 대역폭과 저장소가 되고, Core가 앱 사이트에 CORS로 공개 URL을 대신 받아 주는 프록시가 된다. 브라우저 쪽 캐시는 운영자 설정 없이 같은 효과의 대부분(같은 브라우저의 두 번째 프로젝트부터)을 낸다.

## 10. Studio 통합

### 10.1 스위치와 조각

- **스위치.** `NURITEO_VIRTUAL_KERNEL=1`을 빌드와 실행에 함께 준다. 로컬 개발(`pnpm dev`, `pnpm dev:stack`)은 이 값을 스스로 켜고, `NURITEO_VIRTUAL_KERNEL=0`이면 끈다. 배포 파일(Compose, Helm, 웹 이미지)에서는 운영자가 켠다(10.5절). 빌드는 `public/kernel-runtime/<revision>/`과 `public/__vk_preview/`를 만들고(`apps/web/tooling/build-kernel-runtime-assets.ts`), Studio 페이지가 같은 값을 읽어 터미널과 미리보기를 커널로 바꾼다. 꺼져 있으면 빌드가 두 디렉터리를 지우고 Studio는 이전 런타임(`packages/workers`, `packages/node-runtime`, `packages/workspace-runtime`, `crates/system-wasm`)을 쓴다. 이 문서의 커널은 스위치가 켜졌을 때만 쓰인다.
- **로컬 실행.** `pnpm dev`가 추가 설정 없이 커널을 켠다. `tooling/dev/live-stack.mjs`는 Web에 `NURITEO_VIRTUAL_KERNEL=1`, `NURITEO_RUNTIME_BASE_DOMAIN=runtime.localhost`, `NURITEO_RUNTIME_SIGNING_KEY_FILE=<상태 디렉터리>/runtime-signing-key`를 주고, `next dev` 전에 커널 자산을 만든다. 키는 `deploy/compose/dev-stack.sh init`이 다른 개발 비밀과 함께 만든다. 키가 없는 옛 상태 디렉터리에서 `--web-only`로 돌리면 키 변수를 넘기지 않고, 루프백 개발이므로 미리보기 키로 대신한다(10.2절). `*.localhost`는 Chrome이 스스로 루프백으로 풀고 `127.0.0.1`과 다른 사이트로 보므로 DNS, 인증서, 와일드카드 표시가 필요 없다. Web만 읽는 커널 변수는 Core에 넘기지 않는다(Core는 모르는 `NURITEO_*` 변수를 거절한다). `pnpm dev:stack`(`dev-stack.sh up`)도 같은 값으로 `compose.virtual-kernel.yaml`을 덧붙이고, 웹 이미지를 `localhost/nuriteo-web:dev-virtual-kernel`로 짓는다. 둘 다 `NURITEO_VIRTUAL_KERNEL=0`이면 이전 런타임을 쓴다.
- **제품 템플릿.** 저장본이 없는 새 프로젝트는 제품 템플릿(`packages/browser-host/src/onboarding/templates.ts`)의 커널 판으로 열린다(`getProjectTemplate(id, "kernel")`, `apps/web/src/runtime/kernel/kernel-starter.ts`). 소스 파일은 같고 `package.json`만 다르며 `pnpm-lock.yaml`이 없다. 이전 런타임용 판은 커널에서 설치되지 않는다. 커널에는 npm만 있어 `pnpm-lock.yaml`의 `product-fixture` 표시는 의미가 없고, Vite 6은 네이티브 esbuild에 기대는데 그 설치 스크립트가 `wasm32`에서 실패하며, Next 15의 SWC는 wasm 판보다 네이티브를 먼저 불러 실패한다(8.6절). 그래서 커널 판은 Vite 8(Rolldown의 wasm 바인딩, `lightningcss-wasm`)과 Next 16(실행 중에 wasm SWC를 받는다)을 쓰고, 판은 `tests/fixtures/vite-react-kernel`, `tests/fixtures/next-app`과 같다(`apps/web/test/runtime/kernel-starter.test.ts`). 잠금 파일은 첫 `npm install`이 `package-lock.json`으로 쓴다. 이전 런타임은 Next 15.5.26만 싣고 잠금 파일의 표시를 읽으므로 이전 판은 그대로 둔다. Vite + Vue, Vite + Svelte, Vite + TypeScript, Node.js + Express 템플릿은 커널 판만 있다(`packages/browser-host/src/onboarding/kernel-templates.ts`). 이전 런타임에는 Vue SFC와 Svelte 컴파일러가 없고 프로젝트의 Node 서버를 돌릴 곳도 없으므로, 커널이 꺼져 있으면 새 프로젝트 화면이 이들을 내놓지 않는다. 판은 `tests/fixtures/<템플릿>-kernel`과 같다. Express 템플릿의 `npm run dev`는 `node --watch-path=src`다. 커널의 node는 `--watch`를 Node의 `internal/main/watch_mode`로 돌리지만(`packages/node-layer/src/cli.ts`), ES 모듈의 정적 import는 브라우저가 연결해 watch 모드에 알려지지 않으므로 감시할 폴더를 적는다. `apps/web/test/runtime/kernel-templates-browser.test.ts`(`pnpm test:kernel-templates-chrome`)가 템플릿마다 새 프로젝트를 Studio에서 열고, 미리보기 실행 버튼의 `nuriteo-install && npm run dev`로 고정한 타르볼을 설치해 개발 서버를 띄운 뒤, 미리보기 창에 템플릿의 페이지가 뜨고 반응하는지, 편집기에서 고친 내용이 다시 불러오기 없이 HMR로(Express는 서버 재시작으로) 미리보기에 닿는지 본다.
- **조각.** `KernelWorkbench`(`packages/browser-host/src/kernel/workbench.ts`)가 커널 워커, OPFS 저장소, 모듈 서비스, 중계, 페이지 프로세스, 터미널을 묶는다. 부팅 때 npm 이미지를 설치한다. 편집기나 React는 모른다. `StudioKernel`(`apps/web/src/runtime/kernel/studio-kernel.ts`)이 Studio 작업 공간과 커널의 `/workspace`를 맞춘다. 앱 쪽에서는 `FramedWorkbench`(`kernel-frame.ts`)가 런타임 프레임에 프로토콜로 말한다.
- **작업 공간 동기화.** 서로 다른 두 저장소를 맞추는 쪽은 `StudioKernel` 하나다. 열 때 마지막 서버 기준(`/home/user/.local/state/nuriteo/studio-baseline.json`)으로 세 방향 비교를 하고, 양쪽 다 바뀐 경로는 커널 쪽을 남기고 알린다. 이후 편집기 쪽은 작업 공간 판 번호를 250 ms마다 보고 커널에 쓰고, 터미널의 Enter 직전에도 비운다. 커널 쪽 변경은 inotify로 받아 120 ms 모은 뒤 작업 공간에 쓴다. `node_modules`, `.git`, `.next`는 커널에만 있다. `.next`가 커널 전용이 되기 전에 작업 공간에 복사된 `.next`는 열 때 작업 공간에서 지운다. 커널의 `.next`는 그대로 둔다. Next 시작 프로젝트에서 `npm run dev` 뒤 페이지를 한 번 열면 파일 트리가 8개에서 61개로 늘었고, 늘어난 파일은 `.next` 아래에 있었다. 이 관찰 뒤에 `.next`를 뺐다. 파일 2,000개, 100 MiB 프로젝트로 잰 값(`pnpm --filter @nuriteo/web bench:kernel-sync`, 디스크 프로필의 Chrome): 터미널을 연 뒤 모든 파일을 커널에 복사하고 준비되기까지 약 0.9초(탐색부터 2.2초), 다시 불러올 때 양쪽을 비교하고 준비되기까지 1.5초, 편집기 수정 하나가 커널에 닿기까지 10 ms 미만이었다. 작업 공간이 담지 못하는 파일(UTF-8이 아닌 파일, 16 MiB 초과, 파일 2,500개 또는 128 MiB 초과. 한도는 `packages/workspace-runtime/src/project-limits.ts`)은 커널에만 남고 알린다.
- **모듈 서비스 워커의 범위.** 모듈 서비스 워커는 프로세스 워커 URL(`...process-worker.js?project=<id>`)을 범위로 등록한다. 그래서 미리보기 서비스 워커를 바꾸지 않고, 프로젝트마다 범위가 달라 다른 프로젝트의 게스트에게 파일을 주지 않는다.
- **실행 버튼.** 스위치가 켜지면 작업 공간을 열 때 미리보기를 스스로 시작하지 않는다. 실행 버튼은 작업 공간을 비운 뒤 활성 터미널에 `nuriteo-install && npm run dev`를 입력한다(10.6절). 포트를 멈추는 버튼은 런타임 프레임의 `signal` 요청으로 그 포트 리스너의 프로세스에 `SIGINT`를 보낸다.

### 10.2 샌드박스 출처

Node 계층은 샌드박스가 아니다. 게스트 워커가 앱과 같은 출처, 같은 렌더러 프로세스에서 돌면, 프로세스 워커의 CSP와 Node 계층이 웹 API(OPFS, IndexedDB, Cache Storage)를 감추는 것이 유일한 벽이 된다. 같은 프로세스의 코드는 시간 부채널로 앱의 메모리를 읽을 수 있다(추론). 그래서 커널 전체를 앱과 다른 사이트의 출처로 옮긴다.

| 조각 | 도는 곳 | 이유 |
|---|---|---|
| Studio, 편집기, 작업 공간, `StudioKernel`의 동기화 | 앱 출처의 페이지 | 세션 쿠키와 API를 쓰는 쪽은 여기뿐이다 |
| 커널 워커, 프로세스 워커, 모듈 서비스 워커와 도우미, OPFS 저장소 | 런타임 출처의 보이지 않는 iframe | 게스트 코드가 닿는 모든 것을 앱과 다른 사이트에 둔다 |
| 미리보기 문서와 미리보기 서비스 워커 | 포트마다 서명된 미리보기 출처의 iframe | 게스트가 만든 페이지는 그 포트 하나만 본다 |

**런타임 출처의 이름.** `k-<42자 base32>.<NURITEO_RUNTIME_BASE_DOMAIN>`이다(`apps/web/src/runtime/kernel/runtime-origin.ts`). 사용자와 프로젝트마다 하나이고 바뀌지 않는다. 바뀌면 OPFS에 저장한 파일을 잃기 때문이다. 그래서 미리보기 바인딩과 달리 만료나 난수를 이름에 넣지 않는다.

- `id`는 HMAC-SHA256(키, `nuriteo/kernel-runtime/v1\0` ‖ 사용자 ID ‖ `\0` ‖ 프로젝트 ID)의 앞 16바이트다. `mac`은 HMAC-SHA256(키, `nuriteo/kernel-runtime-host/v1\0` ‖ `id`)의 앞 10바이트다. 이름표는 `k-` ‖ 소문자 base32(`id` ‖ `mac`)다.
- 키는 이름표에만 쓰는 런타임 서명 키(`NURITEO_RUNTIME_SIGNING_KEY_FILE`, 32바이트 base64url)다. 미리보기 서명 키는 Core도 갖고 미리보기 바인딩, 공개 미리보기 입장 증명, 미리보기 클라이언트 쿠키를 서명하므로, 같은 키를 쓰면 그 용도들의 실수가 런타임 출처를 만드는 힘이 된다. 루프백 앱에 `.localhost` 런타임 도메인인 개발 환경에서만, 변수가 없으면 미리보기 키를 쓴다(`chooseRuntimeSigningKey`). 그때도 MAC 입력의 접두어가 용도를 가르고, 미리보기 바인딩의 서명 입력(16바이트 ‖ 포트 2바이트)과 길이와 접두어가 달라 서로 대신할 수 없다.
- 이름표가 묶는 것은 사용자와 프로젝트다. 만료와 접근 권한은 묶지 않는다. **이름표는 권한이 아니다.** 런타임 출처는 정적 커널 파일만 주고, 프로젝트 데이터는 앱이 세션으로 확인한 뒤 프로토콜로 넘긴다. 접근이 끊긴 사용자가 옛 이름표를 다시 써도 얻는 것은 정적 파일과 자기 브라우저에 남은 그 출처의 저장소뿐이다.
- 이름은 Studio 페이지의 서버 컴포넌트가 만든다. 이미 세션으로 프로젝트를 읽었고 현재 사용자를 API에서 받는다. 브라우저는 이름만 받는다. 미들웨어가 이름표의 `mac`을 확인하고, 틀리면 404다. 사용자와 프로젝트는 이름에 드러나지 않으므로 DNS 질의에도 남지 않는다.
- 이름은 비밀이 아니어도 된다. 런타임 문서는 `frame-ancestors <앱 출처>`라서 앱 페이지만 넣을 수 있다. 앱 밖의 최상위로 열거나 다른 사이트가 넣으면 저장소 분할 열쇠가 달라 그 프로젝트의 OPFS가 보이지 않는다.

**다른 사이트여야 한다.** 출처만 다르면 SameSite 쿠키, 저장소 분할, Chrome의 사이트 격리가 앱과 같은 묶음으로 본다. 그래서 런타임 도메인은 앱과 다른 등록 가능 도메인이어야 한다. 검사는 런타임 도메인이 앱 호스트와 같거나, 앱 호스트를 품거나, 그 하위이거나, 마지막 두 레이블이 같으면 거절한다. 등록 가능 도메인은 레이블이 둘 이상이므로 같은 등록 가능 도메인의 두 이름은 늘 마지막 두 레이블이 같고, 공개 접미사 목록 없이도 같은 사이트를 받아들이지 않는다. 대가로 `co.uk` 같은 다단 접미사 아래의 서로 다른 사이트도 거절한다. 미리보기 도메인도 같은 규칙으로 앱과 다른 사이트여야 하고, 런타임과 미리보기 도메인은 같거나 한쪽이 다른 쪽 아래이면 거절한다. `localhost` 앱과 `*.runtime.localhost`는 Chrome에서 서로 다른 사이트다(`Sec-Fetch-Site: cross-site`로 확인).

**교차 출처 격리와 저장소.** 앱 페이지는 COOP `same-origin`, COEP `require-corp`다. iframe은 `allow="cross-origin-isolated"`와 `sandbox="allow-scripts allow-same-origin"`을 단다. `sandbox`는 최상위 탐색, 팝업, 폼을 막는다. 미리보기 iframe만 `allow-forms`, `allow-downloads`, `allow-modals`, `allow-popups`를 더한다. 사용자의 앱이 폼 제출, 파일 다운로드, `alert`/`confirm`, 새 창 링크를 쓸 수 있어야 한다. 스크립트가 이미 `fetch`로 어디든 요청을 보낼 수 있어 새로 열리는 권한이 거의 없다. 새 창은 `allow-popups-to-escape-sandbox`가 없어 같은 sandbox를 이어받는다. 런타임 프레임과 워커 문서는 COEP `require-corp`, CORP `cross-origin`으로 응답한다. `credentialless` iframe은 쓰지 않는다. 그 iframe은 일회용 저장소 분할을 받아 OPFS가 페이지와 함께 사라진다(추론, 사양). Chrome 158에서 확인한 것은 다음과 같다(앱 `127.0.0.1`, 런타임 `k-….runtime.localhost`).

- 런타임 프레임과 그 워커에서 `crossOriginIsolated`가 참이고, `SharedArrayBuffer`와 워커의 OPFS `createSyncAccessHandle`이 되며, 런타임 프레임에서 서비스 워커를 등록할 수 있다. `sandbox`가 있어도 같다.
- 런타임 프레임이 앱에 보낸 요청은 `Sec-Fetch-Site: cross-site`이고 `SameSite=Lax` 쿠키가 실리지 않는다. 응답은 앱의 CORP `same-origin` 때문에 읽히지 않는다.
- 저장소 분할이 켜진 Chrome 기본값에서 런타임 프레임의 저장소 열쇠는 (앱 사이트, 런타임 출처)다. 같은 프로필에서 브라우저를 다시 켜도 OPFS가 남는다. 같은 런타임 출처를 최상위로 열면 다른 저장소이고, 다른 프로젝트의 런타임 출처도 다른 저장소다. 그래서 분할은 원하는 성질이다. Storage Access API나 최상위 팝업이 필요 없다.
- 서드파티 쿠키를 막은 프로필에서도 분할된 OPFS, localStorage, 서비스 워커가 동작하고 남는다. 쿠키만 막힌다. 비공개 창에서는 그 창이 닫히면 사라진다.
- Playwright는 `ThirdPartyStoragePartitioning`을 끈다. 끈 상태에서 서드파티 쿠키를 막으면 런타임 프레임의 OPFS가 `SecurityError`, 서비스 워커 등록이 거부된다. 실제 사용자 브라우저와 다르므로 시험 하네스는 이 기능을 다시 켠다.

**런타임 출처가 내주는 것.** 같은 Next 앱이 호스트 이름으로 나눠 내준다(`apps/web/src/runtime/kernel/kernel-runtime-assets.ts`, `apps/web/src/middleware.ts`). 정적 버킷으로 옮기려면 아래 헤더를 그대로 붙인다.

| 경로 | 헤더 |
|---|---|
| `/kernel-runtime/frame.html` | CSP `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self'; frame-ancestors <앱 출처>; base-uri 'none'; form-action 'none'`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer` |
| `/kernel-runtime/manifest.json` | `no-store` |
| `/kernel-runtime/<revision>/*` | `public, max-age=31536000, immutable`. `module-sw.js`만 `no-cache` |
| `/kernel-runtime/<revision>/process-worker.js` | CSP `default-src 'none'; script-src 'self' data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'` |

모두 CORP `cross-origin`이고 COEP `require-corp`다. 프로세스 워커의 CSP는 `'self'`라서 요청의 `Host`에 기대지 않으므로 `immutable` 캐시에 다른 호스트의 CSP가 섞일 일이 없다. 런타임 출처에는 앱의 번들도 자격 증명도 없으므로 `'self'`로 넓혀도 잃는 것이 없다. 런타임 프레임 문서의 `connect-src 'self'` 때문에 탈출한 런타임 프레임은 앱으로 `fetch`조차 못 한다(no-cors 포함). 앱으로 요청을 보내는 유일한 길은 자기 자신을 앱 URL로 탐색시키는 것이고, 그 요청에도 세션 쿠키가 실리지 않는다(`kernel-sandbox-browser.test.ts`). 앱 호스트의 `/kernel-runtime/`은 404다.

### 10.3 앱과 런타임 프레임 사이의 프로토콜

처음 한 번만 창 메시지를 쓰고, 이후는 `MessagePort` 하나로 주고받는다(`apps/web/src/runtime/kernel/kernel-frame-protocol.ts`). 양쪽이 경계에서 모든 메시지를 해석한다. 앱은 런타임 프레임을 믿지 않는다. 런타임 프레임이 탈출한 게스트에게 넘어갔다고 가정한다.

1. 런타임 프레임이 부모에게 `{kind: "vk-runtime-ready", version: 1}`를 보낸다. 대상 출처는 `?app=`이고 `location.ancestorOrigins[0]`과 같아야 한다. 부모가 없으면(최상위) 부팅하지 않는다.
2. 앱은 `event.source`가 자기 iframe이고 `event.origin`이 런타임 출처일 때만 `{kind: "vk-runtime-connect", version: 1}`와 포트를 보낸다. 대상 출처를 런타임 출처로 지정한다. 런타임 프레임은 `event.origin`이 앱 출처인 첫 연결 하나만 받는다. ready 전에 보낸 메시지는 사라지므로 앱은 ready를 기다린다.
3. 포트 위의 요청(앱에서 런타임 프레임으로)은 `{id, op, ...}`이고 응답은 `{kind: "reply", id, ok, value | failure}`다.

| op | 인자 | 답 |
|---|---|---|
| `boot` | `storage: "persistent" \| "memory"`, `project` | 없음, 또는 `WorkbenchFailure` |
| `read` | `path` | 바이트 또는 `null` |
| `write` | `path`, 바이트, `mode?` | 없음 |
| `mkdir`, `remove` | `path` | 없음 |
| `symlink` | `target`, `path` | 없음 |
| `list` | `root` | `{path, kind}[]`. `node_modules`, `.git`, `.next`는 건너뛴다 |
| `watch-tree`, `watch-entries` | `root` 또는 `path` | 감시 번호 |
| `unwatch` | 감시 번호 | 없음 |
| `invalidate` | `FsChange` | 답 없음 |
| `terminal-open` | `cols`, `rows`, `cwd`, `env` | 터미널 번호 |
| `terminal-input`, `terminal-resize` | 터미널 번호와 내용 | 답 없음 |
| `terminal-close` | 터미널 번호 | 없음 |
| `signal` | `pid`, `signal` | 없음 |
| `net` | 게스트 포트 하나 | 그 포트에만 묶인 넷 포트(옮겨짐) |
| `sync`, `stats`, `panic`, `close` | 없음 | 커밋, 측정값, 오류 주입, 종료 |

4. 런타임 프레임이 먼저 보내는 사건은 다섯 가지다. `output {terminal, bytes}`, `exit {terminal, status}`, `changed {watch, path?}`, `port {event: {listening, pid, addr}}`, `died {message}`.
5. 앱 쪽 해석 규칙. 경로는 `/`로 시작하고 길이 4096 이하이며 빈 조각, `.`, `..`, NUL이 없어야 한다. 바이트는 `Uint8Array`이고 크기 상한이 있다(출력 조각 1 MiB, 파일 64 MiB). 번호는 앱이 연 것이어야 한다. 어긋난 메시지는 버리고 센다. 앱은 런타임 프레임에 쿠키, CSRF 토큰, 세션 정보를 주지 않는다. 주는 것은 프로젝트 파일, 터미널 입력, 창 크기, 신호 요청뿐이다.

커널 워커에 보내는 메시지의 옮김 목록은 그대로 넘겨야 한다. 버리면 넷 포트가 `DataCloneError`로 실패한다.

### 10.4 Studio의 미리보기

- **미리보기 출처.** 서명된 `r-<id>-p<포트>`이고, 바인딩은 `POST /api/runtime-preview/bindings`가 만든다(`apps/web/src/runtime/preview-origin-contract.ts`). 스위치가 켜지면 미들웨어가 미리보기 호스트에서 `/__vk_preview/sw.js`, `client.js`, `node-native.wasm`을 주고, 서비스 워커가 아직 없는 내비게이션에는 부트스트랩 문서를 준다. 서비스 워커는 `servePreview`다(`preview-worker-main.ts`). 서명은 약 29초 뒤 만료되고 그 뒤 서버는 410으로 답한다. 그래서 서비스 워커가 설치할 때 `client.js`를, 처음 쓸 때 `node-native.wasm`을 그 출처의 Cache Storage에 두고 거기서 준다(`preview/kept-assets.ts`).
- **넷 포트 하나.** 미리보기 문서가 앱에 넷 포트를 청하면, 앱(`studio-kernel-preview.tsx`의 `useKernelPreview`)은 자기가 만든 미리보기 출처인지, 또는 자기가 연 미리보기 팝업 창인지 표에서 찾고, 그 출처의 포트로 런타임 프레임에 `net`을 보낸다. 그래서 한 미리보기가 같은 프로젝트의 다른 리스너(데이터베이스, 다른 개발 서버)에 닿지 못한다.
- **HMR.** Vite 자신의 클라이언트가 주입된 WebSocket 덮개를 거쳐 커널 안의 Vite에 붙는다. 편집기의 변경은 `StudioKernel`의 동기화로 커널 파일이 되고 Vite의 감시가 받는다. 이전 런타임의 HMR 다리는 쓰지 않는다.
- **창.** 포트 사건이 창을 움직인다(`kernel-preview-state.ts`). 리스너가 생기면 그 포트를 보이고, 닫히면 잠시 기다렸다가(다시 시작할 수 있으므로) 비운다. 같은 페이지 안에서는 포트마다 미리보기 출처를 다시 쓴다. 서비스 워커가 이미 등록되어 있으므로 만료된 바인딩도 내비게이션은 서비스 워커가 받는다. 새로 고침, 뒤로, 주소창은 문서 안의 `client.js`가 받아 바로 수락을 알린다. JSON, 일반 텍스트, 다른 사이트처럼 `client.js`가 없는 문서는 답하지 못하므로, 500 ms 안에 수락이 없으면 창이 iframe의 주소를 직접 바꾼다. 창이 보낸 주소에서 리디렉션되거나 페이지가 `history.replaceState`를 부르면 창의 기록은 새 항목을 더하지 않고 지금 항목을 바꾼다. 페이지의 주소는 문서 맨 앞의 일반 스크립트가 알린다(`preview-arrival.ts`). `client.js`는 모듈이라 문서를 다 읽은 뒤에야 실행되므로, 느리게 오는 페이지에서는 그 전에 누른 뒤로 가기가 한 항목을 더 건너뛰기 때문이다.
- **게스트의 HTTPS 서버.** Studio의 미리보기 서비스 워커는 `tlsModule`로 자기 출처의 `/__vk_preview/node-native.wasm`을 받는다(`preview-worker-main.ts`). 그래서 9.2절의 TLS 재시도가 제품에서도 동작한다. 파일은 포트가 TLS만 말한다는 것이 드러난 첫 번째에만 받고, 평문 미리보기는 받지 않는다. 서비스 워커 스크립트의 응답에는 자기 CSP(`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'`)가 붙는다(`kernel-preview-origin.ts`). 브라우저 시험은 `apps/web/test/runtime/kernel-preview-https-browser.test.ts`다.

### 10.5 운영자 설정

| 변수 | 뜻 |
|---|---|
| `NURITEO_VIRTUAL_KERNEL` | `1`이면 커널을 빌드하고 쓴다. 빌드와 실행에 함께 준다 |
| `NURITEO_EXTERNAL_URL` | 앱의 출처. http(s) 출처여야 한다 |
| `NURITEO_RUNTIME_BASE_DOMAIN` | 런타임 출처의 상위 도메인. 190자 이하의 DNS 이름 |
| `NURITEO_RUNTIME_SIGNING_KEY_FILE` | 런타임 이름표의 서명 키 파일(32바이트 base64url, 43자). 운영에서는 필수이고 미리보기 키와 같으면 거절한다 |
| `NURITEO_RUNTIME_WILDCARD_READY` | `true`여야 운영에서 켜진다. 와일드카드 DNS와 인증서를 준비했다는 표시다 |
| `NURITEO_PREVIEW_BASE_DOMAIN`, `NURITEO_PREVIEW_SIGNING_KEY_FILE` | 미리보기 출처와 그 서명 키 |
| `NURITEO_NETWORK_GATEWAY_ENABLED` | `true`면 커널이 Core의 네트워크 게이트웨이를 쓴다. Core에도 같은 값과 허용 규칙을 준다([네트워크 설계](network.md) 8절) |

- **시작할 때 검사한다.** 스위치가 켜진 운영 배포(루프백이 아닌 앱)에서 런타임 도메인이 없거나, 10.2절의 사이트 규칙에 걸리거나, 레이블이 둘 미만이거나, https와 와일드카드 준비 표시가 없거나, 런타임 키가 없거나 미리보기 키와 같으면 Next 서버가 상태 1로 끝난다(`apps/web/src/instrumentation.ts`, `apps/web/src/runtime/kernel/runtime-config.ts`). 다른 키로 조용히 대신하지 않는다. 루프백 개발에서 런타임 도메인이 없으면 경고만 내고 커널 없이 돈다.
- **시작 뒤에 설정이 어긋나면** Studio 페이지는 이름을 만들지 않고 오류 화면을 보이며, 미들웨어는 런타임 도메인의 호스트와 커널 미리보기에 503을 준다. 런타임 호스트가 앱으로 넘어가지 않는다.
- **검사가 보지 못하는 것.** 검사는 `NURITEO_EXTERNAL_URL`의 호스트만 본다. 운영자가 같은 앱을 다른 이름(별칭 도메인)으로도 내거나, 런타임 도메인의 등록 가능 도메인에서 다른 서비스를 돌려 그 도메인 전체에 쿠키를 심으면 검사는 모른다. 런타임 도메인은 이 용도에만 쓴다.
- **키 교체.** 미리보기 서명처럼 이전 키 목록이 없다. `id`가 키에서 나오므로 키를 바꾸면 모든 런타임 출처가 바뀐다. 열린 런타임 프레임은 다음 요청부터 404라 다시 불러야 하고, 옛 출처의 OPFS(커널에만 있는 `node_modules`, `.git`, 작업 공간이 담지 못하는 파일)는 새 출처에서 보이지 않는다. 작업 공간 파일은 서버에서 다시 동기화된다. 그래서 키는 유출이 의심될 때만 바꾼다.
- **운영자의 몫.** 런타임 도메인의 와일드카드 DNS와 TLS 인증서, 앱과 다른 사이트인 도메인 선택, 서명 키 보관, CSP와 COEP를 지우지 않는 프록시다. 절차는 `deploy/compose/README.md`의 "Virtual kernel runtime origin"에 있다.
- **배포 파일.** 셋 다 기본은 꺼져 있고, 끄면 이전과 같은 결과를 낸다. 커널은 앱과 다른 등록 가능 도메인의 와일드카드 DNS와 인증서가 있어야 켜지고, 없이 켜면 Web이 시작하지 않는다. 이 준비는 운영자만 할 수 있으므로 `compose.yaml`만으로 올린 새 설치가 멈추지 않도록 기본을 끔으로 두고, 문서와 로컬 개발이 켠 경로를 기본으로 안내한다. Compose는 `deploy/compose/compose.virtual-kernel.yaml`을 덧붙일 때만 켜진다(`dev-stack.sh up`은 늘 덧붙인다). 이 파일이 웹 이미지의 빌드 인자와 실행 환경에 스위치를 주고, 런타임 도메인과 서명 키 비밀을 넘긴다. Helm 차트는 `virtualKernel.enabled`가 켜질 때만 같은 변수와 키를 Web에 렌더링한다(`deploy/charts/nuriteo/values.yaml`). 웹 이미지는 빌드 인자 `NURITEO_VIRTUAL_KERNEL=1`로 지어야 런타임 자산이 든다(`deploy/docker/web.Dockerfile`). 검사기는 `deploy/compose/check-compose.mjs`, `deploy/charts/nuriteo/tests/check-chart.sh`, `deploy/docker/check-web-image.mjs`다.
- **Core 서버.** Core 서버의 설정 검사는 미리보기 도메인이 앱 호스트와 같은지만 본다(`crates/nuriteo-server/src/config/load.rs`). 스위치를 켠 배포의 미리보기 도메인 사이트 검사는 Next가 대신한다. 이름을 만드는 데 Rust 서버의 변경은 필요 없다. 서명은 Next가 하고, 접근 확인은 이미 하는 `getProject` 호출이다.

### 10.6 설치 스냅샷

설치가 끝난 `node_modules`는 프로젝트의 커널 저장소에 남으므로 다시 연 프로젝트도 그대로 갖고 있다. 설치 스냅샷은 그 위에 두 가지를 더한다. 다시 연 프로젝트가 `npm install` 없이 개발 서버를 띄우고, `node_modules`가 지워지거나 잠금 파일이 예전 것으로 돌아왔을 때 다시 설치하지 않고 되살린다.

- **프로그램.** 실행 버튼은 `nuriteo-install && npm run dev`를 입력한다. `nuriteo-install`은 게스트의 Node에서 도는 보통 프로그램이다(`packages/node-layer/src/install-snapshot.ts`). 런타임 자산 `nuriteo-install.cjs`로 묶이고, 부팅할 때 내용이 다르면 `/home/user/.local/bin/nuriteo-install`에 쓴다(`KernelWorkbench`). 인자를 주면 `npm install`에 그대로 넘기고 건너뛰기와 되살리기는 하지 않는다.
- **키.** SHA-256(형식 판, `process.platform`, `process.arch`, Node 판, npm 판, `package.json`, `package-lock.json`, `.npmrc`)이다. 각 입력에 길이를 앞에 붙여 경계가 섞이지 않는다. `.npmrc`가 없는 것과 빈 것은 다르다. 커널 판은 넣지 않았다. 배포마다 바뀌어 스냅샷이 쓸모없어지는데, 설치 결과는 플랫폼과 Node, npm의 판으로 정해진다.
- **동작.** 잠금 파일이 있으면 키를 만든다. `node_modules/.nuriteo-install.json`의 키가 같고 잠금 파일의 선택적이지 않은 패키지가 모두 있으면 npm 없이 끝난다("설치를 건너뜁니다"). 아니면 그 키의 스냅샷이 있을 때 되살린다("되살렸습니다"). 둘 다 아니면 `npm install`을 돌리고, 성공하면 새 키를 기록하고 스냅샷을 남긴다. npm이 실패하면 그 종료 상태로 끝나고 스냅샷은 없다. npm은 `package.json`만 맞으면 반쯤 풀린 패키지도 설치된 것으로 본다. 그래서 npm이 도는 동안 `node_modules/.nuriteo-installing`을 두고, 다음 실행에 이 파일이 남아 있거나 npm의 숨은 잠금 파일이 없으면 `node_modules`를 지우고 다시 설치한다. 터미널에서 친 `npm install x`가 끊긴 경우(새로고침)에는 숨은 잠금 파일이 그 실행 전의 것이므로, 거기 없거나 판이 다른 패키지 디렉터리만 지운다. 다음 `npm install`도 이것들을 정리하거나 바꾸므로 끝난 설치의 패키지는 지우지 않는다. 링크와 점으로 시작하는 디렉터리는 건드리지 않는다.
- **스냅샷.** `~/.cache/nuriteo/install-snapshots/<키>/node_modules`의 하드 링크 트리다. 디렉터리와 심볼릭 링크는 새로 만들고 파일은 inode를 나눈다. 그래서 스냅샷은 바이트를 두 번 쓰지 않는다. `snapshot.json`을 마지막에 쓰고 임시 이름에서 바꾸므로 중간에 끊긴 스냅샷은 쓰이지 않고 다음 정리에서 지워진다. 되살리기도 임시 디렉터리에 링크를 만든 뒤 이름을 바꾼다. 되살릴 때 링크한 파일 수가 기록과 다르면(지우다 끊긴 스냅샷) 그 스냅샷을 버리고 npm으로 설치한다. 도구가 실행 중에 쓰는 `.vite`, `.vite-temp`, `.cache`는 넣지 않는다. 최근에 쓴 셋만 남긴다.
- **프로젝트 사이에 나누지 않는다.** `node_modules`에는 설치 스크립트가 만든 파일이 있어 타르볼의 무결성으로 검사할 수 없다. 나누는 스냅샷은 한 프로젝트가 다른 프로젝트의 `node_modules`를, 곧 그 프로젝트에서 도는 코드를 바꾸는 길이 된다. 그래서 스냅샷은 프로젝트 자신의 런타임 출처 OPFS에만 있고, 프로젝트 사이에는 9.4절의 타르볼만 나눈다. 같은 이유와 크기(Next 템플릿은 수백 MB) 때문에 서버 객체로 기기 사이에 나누는 것도 하지 않았다.
- **하드 링크의 대가.** 패키지 안의 파일을 제자리에서 고치면(편집기로 `node_modules`의 파일을 고치거나 `patch-package`) 스냅샷의 같은 inode도 바뀐다. npm은 바뀐 패키지를 새 파일로 풀고 옛 디렉터리를 지우므로 설치는 스냅샷을 건드리지 않는다.
- **패키지 캐시 지우기.** Studio ⋯ 메뉴의 "패키지 캐시 지우기"가 공유 패키지 캐시(이 브라우저의 모든 프로젝트)와 이 프로젝트의 스냅샷, `~/.npm/_cacache`, `node_modules`의 키 기록을 지운다(`StudioKernel.clearPackageCaches`). `node_modules`는 다음 실행의 설치가 바꿀 때까지 남는다. 대화 상자가 공유 캐시에서 지운 타르볼 수와 크기를 보인다.
- **시험.** `packages/node-layer/test/install-snapshot.test.ts`(`pnpm test:install-snapshot`)가 호스트 파일 시스템에서 키, 건너뛰기, 되살리기, 다시 설치, 정리를 본다. `apps/web/test/runtime/kernel-install-cache-browser.test.ts`(`pnpm test:kernel-install-cache-chrome`)가 Studio에서 9.4절과 이 절을 함께 본다. 새 프로필의 첫 프로젝트는 모든 타르볼을 레지스트리에서 받고, 다른 런타임 출처의 두 번째 프로젝트는 타르볼을 하나도 레지스트리에서 받지 않는다. 다시 연 두 번째 프로젝트는 `npm install`도 레지스트리 요청도 없이 개발 서버를 띄우고, `node_modules`를 지우면 스냅샷에서 되살린다. 캐시를 지운 뒤의 새 프로젝트는 다시 레지스트리에서 받는다.

## 11. 보안

### 11.1 위협 모델

기준은 악성 npm 패키지다. 게스트 코드는 Node 계층을 완전히 뚫고 자기 프로세스 워커와 런타임 프레임의 모든 JS를 실행할 수 있다고 가정한다.

| 자원 | 게스트가 닿는가 |
|---|---|
| 자기 프로젝트 파일 | 읽고 쓴다. 동기화로 편집기와 다음 저장에 실린다 |
| 바깥 네트워크 | 중계의 정책이 허락하는 요청만(9.1절). 네트워크 게이트웨이를 켜면 운영자의 규칙이 여는 주소까지([네트워크 설계](network.md) 9절). 프로세스 워커의 CSP가 직접 연결(`connect-src 'none'`)을 막는다 |
| 앱의 세션 쿠키와 API | 닿지 않는다. 다른 사이트라 쿠키가 실리지 않고, CORP와 CORS가 응답을 막는다. 런타임 프레임 문서의 `connect-src 'self'`가 요청 자체를 막는다 |
| 앱의 localStorage, IndexedDB, OPFS, Cache Storage | 닿지 않는다. 다른 출처이고 다른 저장소 분할이다 |
| 다른 프로젝트의 파일 | 닿지 않는다. 다른 런타임 출처의 저장소다 |
| 앱 탭, BroadcastChannel, 앱 문서 | 10.3절의 프로토콜로만 말한다. 앱은 모든 메시지를 해석해서 받는다 |
| 같은 프로젝트의 다른 리스너 | 미리보기 문서는 자기 포트의 리스너에만 닿는다 |
| 시간 부채널로 앱 메모리 읽기 | 다른 사이트라 사이트 격리로 다른 렌더러 프로세스다 |

Node 계층을 완전히 뚫은 게스트가 얻는 것은 런타임 출처 하나다. 그 프로젝트의 파일, 그 프로젝트의 커널, 그 프로젝트의 프로토콜 포트다. 프로토콜로 앱에 보낼 수 있는 것은 파일 내용, 터미널 출력, 포트 사건뿐이다.

런타임 출처 안쪽에도 두 겹이 있다. 프로세스 워커의 CSP가 연결을 막고 스크립트를 모듈 서비스 경로로 묶으며, Node 계층이 워커의 웹 API를 감춘다. `kernel-terminal-browser.test.ts`가 이 두 겹을 확인한다. XHR, `fetch`, 프로토타입으로 찾은 OPFS와 IndexedDB와 Cache Storage, 앱 스크립트 가져오기가 모두 거부되고, BroadcastChannel은 앱 탭에 닿지 않는다. 런타임 출처는 이 두 겹이 뚫린 경우를 위한 것이다.

### 11.2 남는 위험

- **같은 런타임 도메인의 프로젝트끼리.** 운영 도메인 아래의 런타임 출처들은 같은 사이트라 한 렌더러 프로세스를 나눌 수 있다. 저장소는 출처마다 따로지만 시간 부채널은 막지 못한다. 런타임 도메인을 Public Suffix List에 올리면 프로젝트마다 다른 사이트가 된다. 개발용 `*.localhost`는 이미 이름마다 다른 사이트다(추론, Chrome의 등록 도메인 규칙).
- **중계를 통한 유출.** 악성 패키지는 허용된 호스트(기본은 레지스트리와 Google Fonts의 허용 경로)에 아무 경로와 쿼리로 `GET`을 보낼 수 있다. 그 서버의 로그로 프로젝트 파일을 흘릴 수 있다.
- **DNS 재바인딩.** 허용 목록에 이름을 더하면 그 이름이 사설 주소로 풀려도 브라우저가 연결한다. 중계는 이름만 본다.
- **리디렉션.** 브라우저가 리디렉션을 따라가므로, 정책 밖으로 리디렉션된 요청은 응답만 막히고 요청 자체는 나간다.
- **레지스트리의 CORS.** npm 경로는 `registry.npmjs.org`의 CORS 동작에 의존한다. 공개된 약속이 아니다. 바뀌면 `serverRelay`가 필수가 된다.
- **서비스 거부.** 탭의 CPU와 메모리를 다 쓰는 게스트는 막지 않는다.
- **미리보기의 TLS.** 미리보기가 게스트의 HTTPS 서버에 말할 때 인증서를 검증하지 않는다. 연결이 탭 밖으로 나가지 않으므로 받아들인다(9.2절).
- **운영 설정.** 별칭 도메인과 런타임 도메인의 다른 쓰임은 시작 검사가 보지 못한다(10.5절).
- **공유 패키지 캐시의 존재 여부.** 한 프로젝트는 어떤 공개 타르볼이 캐시에 있는지 응답 시간으로 알 수 있다. 같은 브라우저 프로필의 다른 프로젝트가 그 판을 설치했다는 뜻이다. 내용과 목록은 얻지 못하고, 담기는 것은 자격 증명 없이 받은 공개 타르볼뿐이다(9.4절). 악성 프로젝트는 캐시를 채워 다른 항목을 밀어낼 수 있고, 결과는 느린 설치다.

### 11.3 게스트가 준 것으로 커널은 끝나지 않는다

한 탭의 모든 프로세스가 커널 하나를 나눠 쓴다. 커널이 패닉하거나, 스택이나 메모리를 다 쓰거나, 끝나지 않는 고리에 들면 탭의 모든 프로그램이 함께 멈춘다. 그래서 **게스트가 준 것은 무엇이든 오류로 돌아갈 뿐 커널을 끝내지 않는다**. 사용자 네임스페이스의 root는 권한이 없는 사용자이므로 이 규칙은 마운트와 이미지에도 그대로 적용된다.

- **위로 걷는 고리.** 부모를 따라가는 모든 고리는 `vfs::Climb`이 지켜본다. 오버레이의 계층은 밑에서 옮겨질 수 있고 이미지의 `..`은 이미지가 정하므로, 디렉터리가 원을 이룰 수 있다. 깊이에는 한도가 없어 횟수로 막지 않고 지나온 곳으로 돌아왔는지를 본다. 경로는 `ELOOP`, `PATH_MAX`보다 긴 `getcwd`와 `readlink`는 `ENAMETOOLONG`이다.
- **재귀.** 디렉터리의 깊이, 마운트의 깊이, 피어 그룹의 깊이만큼 들어가는 재귀는 없다. 브라우저의 스택은 1 MiB다.
- **마운트.** 네임스페이스마다 `fs.mount-max`개까지다. 기본값은 4096이고 root가 16,384까지 올린다. podman의 컨테이너와 systemd의 부팅 시험은 128개로도 통과한다. 커널 전체로는 65,536개다. 넘으면 아무것도 복사하지 않고 `ENOSPC`다. 퍼지는 마운트는 퍼지는 곳을 모두 세고 나서 만든다. Linux의 기본값은 100,000이지만 그곳의 복사는 중간에 끊을 수 있다. 없어진 마운트는 표에서 빠지고 번호는 다시 쓰이지 않는다.
- **io_uring.** 링 하나에 끝나지 않은 항목과 가져가지 않은 완료를 합해 65,536개, 128 MiB까지, 모든 링에 524,288개, 512 MiB까지다. 넘는 항목은 제출 링에 남고 `io_uring_enter`는 받은 수만 돌려준다. 하나도 못 받으면 `EAGAIN`, 완료를 가져가야 자리가 나면 `EBUSY`다.
- **오버레이의 작업 디렉터리.** 전에 쓰던 `work`는 마운트하는 이의 권한으로 지운다. Linux의 `ovl_workdir_cleanup`처럼 두 단계까지만 지우고, 지우지 못하면 마운트가 실패한다. Linux는 이때 읽기 전용으로 마운트한다.

이 규칙은 `crates/system-core/tests/hostile.rs`가 지킨다. 시험마다 1 MiB 스택과 시간의 상한이 있어, 되살아난 고리는 시험 전체를 멈추지 않고 실패한다. 오버레이와 그 계층, 바인드 마운트, io_uring 항목은 정해진 씨앗의 난수로도 돌린다. 더 오래 돌리려면 경우의 수를 준다.

```sh
NURITEO_FUZZ_CASES=10000 cargo test --release -p system-core --all-features --test hostile fuzz
```

## 12. 성능과 메모리

### 12.1 프로세스 시작

`pnpm bench:spawn-cost`(`tests/system/browser/spawn-cost-bench.ts`)는 Chrome에서 `nuriteo_spawn`부터 `wait4`까지의 벽시계 시간을 잰다. 따뜻한 값은 프로그램마다 연속 시작 여러 묶음(기본 30회씩 5묶음)의 중앙값이고, 커널 호스트가 미리 띄운 워커를 쓴다. 차가운 값은 페이지 로드와 커널 부팅 뒤의 첫 시작이다. 단계별 시간(워커 시작, 런타임 로드, 시작, 프로그램, 종료와 거둠)도 낸다.

| 프로그램 | 따뜻한 시작, 중앙값 |
|---|---|
| `true` | 1.8 ms |
| `sh -c true` | 3.1 ms |
| `node -e 0` | 27.1 ms |
| `node hello.mjs` | 33.6 ms |

`main`의 `cf8d76ae`, 조용한 12코어 Apple Silicon 기기에서 쟀다. 코어 유틸리티와 셸은 Node를 띄우지 않으므로 Node보다 한 자릿수 빠르다.

### 12.2 Next.js 여정

next-app 픽스처(Next.js 16.5.1, React 19.3.1), Chrome, 번갈아 3회, 중앙값과 범위(ms). `pnpm test:next-chrome`과 `pnpm test:next-turbopack-chrome`의 같은 여정이다. 메모리는 주 렌더러의 `phys_footprint`다. webpack과 Turbopack 열의 시간은 커밋 `1fd5da8c`에서 다른 시험 없이 쟀고 부하 평균은 1.6~3.4였다(2026-12-13). `pollIntervalMs: 100` 열과 메모리, 워커 수는 커밋 `9243b459`에서 잰 값이다. 그때는 다른 Chrome 시험이 함께 돌아 부하 평균이 5~13이었다.

| 단계 | webpack(기본) | Turbopack | Turbopack, `pollIntervalMs: 100` |
|---|---|---|---|
| 첫 페이지 | 3,983 (3,740~3,985) | 3,332 (3,025~3,346) | 3,579 (2,988~3,758) |
| Fast Refresh | 77 (76~78) | 234 (193~275) | 154 (140~168) |
| 서버 컴포넌트 수정 | 83 (82~83) | 345 (343~366) | 119 (109~127) |
| `next build` | 8,198 (8,132~8,213) | 6,193 (6,050~6,559) | 7,108 (6,851~7,638) |
| `next start` 첫 페이지 | 294 (289~295) | 549 (541~552) | 550 (539~572) |
| 최대 / 유휴 메모리 | 1.5 / 1.5 GiB | 2.4 / 1.9 GiB | 2.5 / 1.9 GiB |
| 유휴 워커 수 | 8 | 19 | 19 |

- 그 뒤 들어온 비동기 컨텍스트 재작성은 같은 여정에서 `next build`와 탭 메모리를 잡음 안에서 바꾸지 않았다(6회씩 번갈아). OpenSSL 기반 암호(8.5.6절)가 이 여정에 준 영향은 재지 않았다.
- Turbopack의 수정 반영이 느린 원인은 감시 방식이다. WASI에는 파일 사건이 없어 패키지의 Turbopack이 notify의 폴링 감시기로 300 ms마다 디렉터리를 읽는다. 커널의 inotify를 쓸 길은 패키지를 고치지 않고는 없다. `next.config`의 `watchOptions.pollIntervalMs`가 간격을 바꾼다. 50이면 서버 수정이 129 ms, Fast Refresh가 97 ms였고, 유휴 중 렌더러 CPU가 10%에서 20%로 늘었다. 이 값은 webpack의 감시도 폴링으로 바꾸므로 플랫폼 기본값으로 넣지 않았다.

### 12.3 전송과 저장소

- **시스템 콜 왕복.** 7.2절의 P1 실험이다. 바쁜 클라이언트 하나에서 256바이트 호출은 중앙값 0.26 µs, p99 0.83 µs였다. 메인 스레드의 `waitAsync` 경로는 256바이트에서 0.5~3.5 µs였다. 이 실험은 초인종의 대기 비트맵보다 앞선다.
- **저장소.** 6.4절의 P2 실험이다. 커널을 거친 영속 `/`와 메모리 파일 시스템의 비교는 `pnpm bench:kernel-storage-chrome`이 잰다.

### 12.4 암호

- OpenSSL의 상수 시간 AES는 크기와 상관없이 15~16.5 MB/s다. 엔진의 SubtleCrypto는 호출당 약 15 µs(Chrome)에서 300 µs(바쁜 Node 워커)의 고정비 뒤에 1~7 GB/s다. 4 KiB에서 엔진이 늘 절반 이하의 시간이라 문턱을 4 KiB로 두었다. 16 MiB AES-GCM이 2.84초에서 8 ms가 됐다(커밋 `16f497ac`, Chrome 158에서 1080건 비교).
- OpenSSL을 넣을 때 잰 호스트 Node 대비 비율은 RSA-2048 서명 약 7배, P-256 서명 약 40배, 상수 시간 AES 약 200배 느림이었다.
- 1024비트 DH 매개변수 생성은 후보 하나의 93%가 1024비트 Montgomery 거듭제곱(Miller-Rabin 1라운드)이고, 후보당 비용은 RSA 서명과 같은 호스트의 6.6~6.7배다. 실행마다 후보 수가 1189~13188개로 퍼지므로 한 번의 비교가 크게 흔들린다. 13배로 보였던 것은 이 편차다.

### 12.5 압축 유틸리티

20 MiB 묶음, Node 워커 안에서(브라우저 아님). 커밋 `5fcc8eca`와 `3c6fc47e`의 측정이다.

| 작업 | 이 구현 | Debian의 GNU |
|---|---|---|
| `gzip -c` | 0.63초 | 0.56초 |
| `gzip -dc` | 0.16초 | 0.10초 |
| `tar -x` | 0.16초 | 0.03초 |
| `tar -xz` | 0.24초 | 0.11초 |
| `tar -c` | 0.09초 | 0.02초 |
| `tar -cz` | 0.60초 | 0.61초 |

### 12.6 미리보기

Chrome, 6라운드 교대, 중앙값과 범위. 커밋 `c0de19ca` 시점의 측정이고, 그 뒤 쿠키 통과 TLS 재시도가 같은 경로에 들어왔으므로 기록으로만 둔다. 작은 응답의 초당 요청은 동시 1개에서 미리보기 1853(1704~2560), 호스트 Chrome에서 호스트 Node로 2078(1743~2852)이었고, 동시 16개에서 7439(5796~8566)와 7071(5804~7367)이었다. 100 MB 내려받기는 미리보기 182 ms, 게스트끼리 73 ms, 호스트 36 ms였다.

### 12.7 메모리와 주소 공간

- **wasm 메모리는 주소 공간을 예약한다.** wasm32 메모리 하나가 약 8 GiB를 예약하므로 `node-native.wasm`은 런타임마다 인스턴스 하나다(8.5.3절).
- **Rolldown.** 인스턴스마다 공유 메모리를 초기 1 GiB, 최대 4 GiB로 예약하고, 건드린 만큼만 상주한다(8.7절).
- **리눅스 프로그램.** riscv64 프로그램의 메모리는 384 MiB로 시작해 4 GiB 가까이까지 자란다. Windows의 엔진은 메모리의 처음 크기를 모두 커밋한다([주소 공간](address-space.md)).
- **닫힌 채널.** `SharedArrayBuffer`는 V8의 수집 압력에 세지 않으므로 커널 호스트가 수집을 재촉한다(8.2절).
- **파일 메타데이터.** inode 표와 디렉터리는 메모리에 있다. 대가로 `stat`이 저장소에 가지 않는다. 파일 10만 개에서 수십 MB로 본다(추론).
- **파일 크기.** 메모리에 있는 파일이 차지하는 것은 모두 합해 3 GiB까지다. 구멍은 차지하지 않는다(6.3절).
- **렌더러의 예약 한도.** Chrome 렌더러 프로세스 하나가 예약할 수 있는 주소 공간은 약 1 TiB이고, 그 프로세스의 모든 워커가 나눠 쓴다. wasm32 메모리는 `maximum`을 작게 줘도, 공유 메모리로 만들어도 하나당 약 8 GiB를 예약한다(한 페이지에서 124개까지 만들어졌다). 크기가 늘어나는 `SharedArrayBuffer`는 `maxByteLength`만큼 예약한다. 한도를 넘으면 새 버퍼 생성이 `RangeError: Array buffer allocation failed`로 실패하고, 실제로는 새 스레드의 포트 수신함에서 먼저 드러난다. 그래서 런타임당 wasm 인스턴스 수가 설계 제약이다. `node-native.wasm`을 바인딩들이 공유하고, 동적 `import(`가 없는 소스에는 모듈 렉서를 만들지 않는다. 이 변경 뒤 webpack Next 여정의 예약 최고점은 약 284 GiB에서 188 GiB로 줄었다(할당 프로브로 측정).
- **워커와 런타임의 단위 비용.** 인스펙터를 붙이지 않고 잰 주 렌더러 `phys_footprint` 증가분으로, Chrome의 빈 워커가 약 1 MiB, 번들만 실은 풀 워커가 약 5 MiB, 유휴 `node` 프로세스가 약 16 MiB, `worker_threads` 스레드가 약 20 MiB다. Playwright는 워커마다 인스펙터를 붙여 1.4~3.4 MiB를 더하므로, 시험 하네스로 잰 값은 그만큼 크다.
- **막힌 스레드는 메모리를 돌려주지 않는다.** 유휴 프로세스의 힙은 수십 초에 걸쳐 줄지만, `Atomics.wait`에 막힌 스레드는 그대로다. V8의 메모리 축소가 그 스레드의 이벤트 루프에서 돌기 때문으로 본다(추론).
- **종료된 워커.** Chrome은 스크립트를 실행 중인 워커를 `terminate()` 뒤 약 2초 기다렸다가 강제로 끝낸다. 유휴 워커는 1 ms 안에 끝난다. 시스템 콜에 막힌 워커는 채널을 닫을 때 깨우므로 수 ms 안에 끝난다. wasm 안의 futex에 막혔거나 연산 중인 스레드만 2초가 남고, 그동안 메모리와 예약을 쥔다.

### 12.8 알려진 상한

- 커널 워커 하나가 모든 시스템 콜을 차례로 처리한다. 바쁜 프로세스가 많으면 커널이 병목이 된다(7.2절).
- 호출 하나의 데이터는 1 MiB까지이고 큰 입출력은 나뉜다.
- wasm 바인딩(Rolldown, SWC, lightningcss)은 네이티브보다 느리다.

### 12.9 설치와 부팅

`pnpm test:kernel-install-cache-chrome`(`apps/web/test/runtime/kernel-install-cache-browser.test.ts`)의 여정을 템플릿마다 잰 값이다(ms, 각 1회). Playwright 경로가 고정한 타르볼로 `registry.npmjs.org`를 대신한다. 지연 0은 로컬 응답이고, `--latency 150`은 레지스트리 응답마다 150 ms를 더해 실제 레지스트리의 왕복(9.1절의 CDN 미스 250~300 ms, 히트 17~50 ms)에 가깝게 한다. 2026-12-21, 조용한 12코어 Apple Silicon, Chrome. "부팅"은 페이지 이동부터 커널 터미널의 프롬프트까지, "설치"는 실행 버튼부터 설치 단계의 끝까지, "개발 서버"는 실행 버튼부터 개발 서버의 준비 줄까지다.

| 단계 | Vite, 지연 0 | Vite, 150 ms | Next, 지연 0 | Next, 150 ms |
|---|---|---|---|---|
| A. 새 프로필의 첫 프로젝트: 부팅(차가움) | 1,645 | 1,760 | 1,544 | 1,911 |
| A. 설치(타르볼 모두 레지스트리) | 1,517 | 5,541 | 4,978 | 10,148 |
| B. 두 번째 새 프로젝트: 부팅 | 1,530 | 1,563 | 1,529 | 1,615 |
| B. 설치(타르볼 모두 공유 캐시) | 1,180 | 4,058 | 4,044 | 7,614 |
| B를 다시 열기: 부팅(따뜻함) | 924 | 1,021 | 1,107 | 1,284 |
| B를 다시 열기: 설치 단계(건너뜀) | 179 | 138 | 144 | 181 |
| B를 다시 열기: 개발 서버까지 | 10,751 | 10,767 | 11,301 | 11,259 |
| `node_modules`를 지운 뒤 스냅샷에서 되살리기 | 1,431 | 1,442 | 1,627 | 1,533 |
| 같은 트리에서 `npm install`(비교) | 282 | 324 | 321 | 373 |

- 레지스트리 요청은 Vite가 타르볼 32개와 메타데이터 62개, Next가 타르볼 30개와 메타데이터 73개다. B는 두 템플릿 모두 타르볼 요청이 0개이고 메타데이터 요청은 A와 같다. 그래서 공유 캐시가 줄이는 것은 타르볼의 왕복이다. 150 ms 지연에서 Vite 설치가 27%, Next가 25% 줄었다. 지연 0에서는 차이가 잡음 수준이다(같은 조건의 다른 실행에서 Next B가 A보다 0.9초 느렸다). 남은 시간의 대부분은 차례로 오가는 메타데이터 요청과 압축 풀기다.
- 다시 연 프로젝트의 설치 단계는 0.2초 아래이고 레지스트리에 요청하지 않는다. npm 자신도 최신 트리에서는 0.3~0.4초에 끝나므로, 건너뛰기가 아끼는 것은 그 정도와 레지스트리 접근이다. 스냅샷의 몫은 `node_modules`가 없어졌을 때 1.4~1.6초에 되살리는 것이다. 같은 경우 다시 설치하면 위 A나 B의 설치 시간이 든다.
- 다시 연 페이지에서 첫 `npm run dev`는 약 11초로, 같은 페이지에서 개발 서버를 이미 한 번 띄운 뒤의 2~4.6초보다 길다. 설치와 무관하게 새 페이지의 첫 개발 서버 시작이 느린 것이고, 원인은 재지 않았다(모듈 서비스와 코드 캐시가 차가운 것으로 추론). 부팅 스냅샷이 줄일 수 있는 것은 설치 단계뿐이다.

## 13. 시험

### 13.1 실제 Linux와 대조한다

`system-core`는 외부 의존이 없는 순수 Rust라 네이티브로 빌드된다. 그래서 같은 시스템 콜 열을 실제 Linux와 비교할 수 있다(`crates/system-conformance`).

- **두 실행기.** 가상 커널 쪽은 `Kernel`을 직접 불러 결과 열을 낸다. Linux 쪽은 같은 스크립트를 실제 시스템 콜로 실행하는 작은 Rust 프로그램이다. 반환값, 오류 번호, 읽은 바이트를 해석한 필드 단위로 대조한다. inode 번호와 시간은 정규화한다.
- **스크립트.** 손으로 쓴 것과 무작위로 만든 것(`RANDOM_SCRIPTS`, 300개)을 함께 쓴다. 차이가 나면 그 스크립트가 회귀 시험이 된다. 새 시스템 콜은 대조 스크립트와 함께 들어온다.
- **멈추는 단계.** 스크립트는 "이 호출은 N번째 단계가 끝날 때까지 돌아오지 않는다"를 표현한다. 양쪽 모두 태스크를 스레드나 프로세스로 돌린다. 실제 Linux에서 "아직 멈춰 있음"은 시간으로만 확인할 수 있으므로 유예 시간을 두고 확인하고, 정확한 시간은 단언하지 않는다. 이것이 없으면 파이프, `epoll`, `wait4`를 대조할 수 없다.

대조가 거짓 확신을 주지 않도록 기준 환경을 고정한다.

- **aarch64에서 돌린다.** `epoll_event`와 `stat`의 배치, 시스템 콜 번호가 x86-64와 다르다. CI의 `kernel-conformance` 작업이 `ubuntu-24.04-arm`에서 돈다(`.github/workflows/ci-fast.yml`).
- **root가 아닌 사용자로 돌린다.** root는 권한 검사를 건너뛰어 `EACCES` 경우가 검사 없이 통과한다. 기준 기기의 보안 모듈도 결과를 바꾼다. SELinux가 켜진 VM에서 `faccessat2`의 한 조합이 달랐다.
- **기준 파일 시스템은 tmpfs다.** 메모리 파일 시스템과 가장 가깝다. 파일 시스템마다 다른 값(`getdents64`의 순서와 `d_off`, `st_blocks`, 접근 시간, 구멍이 있는 파일의 `SEEK_DATA`)은 정규화한다. 비어 있지 않은 디렉터리로의 `rename`은 tmpfs가 `ENOTEMPTY`, overlayfs가 `EEXIST`이므로 둘을 같게 본다.
- **환경을 고정하고 어긋나면 거부한다.** 사용자 1000:1000과 보조 그룹 없음, tmpfs 위의 작업 디렉터리, 기본값의 `net.core.{r,w}mem_{default,max}`(212992)와 `net.unix.max_dgram_qlen`(10)이다. Linux 쪽 실행기는 이 중 하나라도 다르면 대조를 거부한다(`crates/system-conformance/src/linux.rs`). 개발자와 CI가 같은 `crates/system-conformance/reference.sh`로 고정된 컨테이너(`rust:1.97.1-slim-bookworm`, podman이나 docker) 안에서 돌린다. `net.core` 값은 네트워크 네임스페이스가 호스트 값을 그대로 보이므로 CI가 호스트에서 되돌린다. 컨테이너 없이 GitHub arm64 러너에서 돌리면 ext4, 다른 uid, 보조 그룹, 늘린 소켓 버퍼 때문에 120곳이 어긋났다.
- **대조하지 않는 것을 적어 둔다.** 깨울 수 있는 RTC가 없는 기기에서 `CLOCK_REALTIME_ALARM`의 `clock_nanosleep`은 `EOPNOTSUPP`이고 이 커널에서는 `CAP_WAKE_ALARM`이 있으면 되므로 대조하지 않는다. `kill(-1)`처럼 대조 실행이 보낼 수 없는 호출은 커널 단위 시험이 맡는다. 전송, 워커 간 경쟁, JS 실행기는 이 대조 밖이다.

Linux Test Project의 시스템 콜, 컨테이너, 제어 그룹 테스트 1420개도 돌린다(`pnpm test:ltp`). 결과와 규칙은 [Linux Test Project](ltp.md)에 있다.

셸과 코어 유틸리티도 Linux와 대조한다. `packages/process-runtime/test/conformance/generate.ts`가 `debian:bookworm-slim`의 dash, bash, GNU 도구에서 기대값을 기록하고, 시험이 커널 위의 결과와 비교한다.

### 13.2 호스트 Node와 대조한다

- **시나리오.** `packages/node-layer/test/compare.ts`가 같은 프로그램을 호스트 Node와 커널 위의 Node에서 돌려 출력을 비교한다. 자식 프로세스, 네트워크, 비동기 컨텍스트(`test/async-context-scenarios/`), 패키지(ws, sirv, gRPC, undici, jose 등) 시나리오가 이 방식이다.
- **Node 자신의 테스트.** `pnpm test:node-layer-suite`가 Node 저장소의 테스트 일부(`packages/node-layer/third_party/node/test`, 목록은 `scripts/vendor-manifest.ts`의 `TEST_SLICE`)를 커널 위에서 돌린다. 실행 전에 거르는 규칙은 `test/node-suite-areas.ts`에 있다. 통과 목록은 저장소에 두지 않고, 실행이 표를 출력한다.
- **실제 도구의 여정.** 실제 npm 설치(`pnpm test:npm-chrome`), Vite(`pnpm test:preview-vite-chrome`, `pnpm test:module-loader-vite`), Next.js(`pnpm test:next-chrome`, `pnpm test:next-default-chrome`, `pnpm test:next-turbopack-chrome`), 메타 프레임워크의 기본 시작 앱(`pnpm test:astro-chrome`, `test:sveltekit-chrome`, `test:nuxt-chrome`, `test:react-router-chrome`, `test:angular-chrome`, `packages/browser-host/test/preview/frameworks.test.ts`), 미리보기(`pnpm test:preview-chrome`), Studio 터미널(`pnpm test:kernel-terminal-chrome`)이 Chrome에서 돈다.

### 13.3 고정된 입력

시험이 쓰는 npm 패키지는 모두 판과 무결성이 고정되어 있다. 고정값은 픽스처마다 `tests/fixtures/<이름>/tarballs.json`에 있다(next-app, next-default-app, next-app-turbopack, vite-react-kernel, 템플릿마다의 `*-kernel`, vite-smallest, astro-app, angular-app 등 21개).

- `pnpm fetch:test-inputs`(`packages/module-loader/test/browser/test-inputs.ts`)가 없는 타르볼을 `registry.npmjs.org`에서 익명으로 받아 무결성을 확인하고, 호스트에 설치하는 트리 픽스처는 고정된 타르볼을 내주는 로컬 레지스트리에서 다시 만든다. `--check`는 확인만 하고 `--update`는 다시 고정한다.
- 캐시는 `NURITEO_TEST_INPUTS`, 없으면 git이 무시하는 `tests/fixtures/.inputs`다.
- 입력이 없으면 시험은 이유와 고칠 명령(`pnpm fetch:test-inputs`)을 말하고 실패한다. 입력이 없는 시험이 통과로 읽히지 않게 하기 위해서다.
- 게스트의 npm은 시험에서 인터넷이 아니라 고정된 타르볼을 내주는 로컬 레지스트리에서 설치한다. Google Fonts 같은 바깥 요청은 Playwright 경로가 대신 답한다.

### 13.4 기다림과 순서

시험은 시간에 기대지 않는다.

- **사건을 기다린다.** 다른 프로세스나 워커의 진행은 정해진 시간 대신 그 결과를 기다린다. 예: 고아가 된 좀비를 거두는 것, 멈춤과 재개, 죽인 자식, Linux가 PTY 데이터를 다 옮기는 것을 기다린 뒤에 관찰한다.
- **보장된 순서만 고정한다.** 단언하는 순서는 Node나 Linux가 보장하는 것뿐이다. 예: 타이머 순서 시험은 Node가 보장하는 순서만, 바인딩 콜백의 컨텍스트 프레임 비교는 Node가 보장하는 것만, fork IPC의 연결 끊김 줄은 집합으로 비교한다.
- **잠든 상태는 커널에 묻는다.** 다른 프로세스가 시스템 콜 안에서 잠들었는지는 정해진 시간을 자는 대신 `/proc/<pid>/stat`의 상태와 `/proc/loadavg`의 스레드 수로 확인한다(`packages/browser-host/test/kernel/kernel-host.test.ts`).
- **남은 시간 한도는 멈춤 감지기다.** 시험에 남은 시간 값은 통과 조건이 아니다. 끝나지 않는 실행을 실패로 바꾸는 상한일 뿐이고, 정상 실행보다 훨씬 길게 잡는다.
- **끼어들기는 시계가 아니라 열거로 확인한다.** 초인종의 깨움 규칙은 클라이언트의 요청 게시와 커널 루프의 모든 끼어들기를 결정적으로 훑어 확인한다(`packages/protocol/test/kernel-channel/doorbell-interleaving.test.ts`).

### 13.5 심은 버그

시험이 실제로 잡는지를 확인하려고 결함을 일부러 심는다. `pnpm test:storage-mutations`(`crates/system-storage/mutations.ts`)는 저장소와 커널의 영속 경로에 결함 18개(저널 순서, 체크섬, 찢긴 꼬리, 압축, 커밋 타이머 등)를 하나씩 심고 시험이 각각을 잡는지 확인한다. 저장소는 모든 장치 호출에서 충돌시킨 뒤 모델과 비교해 복구를 확인하고, 커널의 영속 `/`는 무작위 시스템 콜 열 아래에서 재부팅과 충돌을 시험한다.

### 13.6 로컬 CI

`pnpm ci:local`(`tooling/ci/run-job-locally.ts`)은 GitHub Actions 작업 하나의 `run:` 단계를 차례로 `tooling/ci/Containerfile`로 만든 Linux 컨테이너에서 돌린다. 작업 트리를 새 git 저장소에 복사하고, 실패해도 다음 단계로 가서 통과와 실패 표를 낸다. 체크아웃과 pnpm, Node, Rust 준비는 이미지가 맡고, 그 밖의 액션은 건너뛴다. `--list`, `--steps`, `--logs`, `--platform`을 받는다.

## 14. 한계

지금 동작하지 않는 것과 그 이유다.

**네트워크와 TLS**

- 바깥 호스트로의 HTTP/2(`http2.connect('https://…')`)는 되지 않는다. 다리는 ALPN을 협상하지 않고 중계는 HTTP/1.1만 읽는다. 브라우저의 `fetch`가 바깥에서 HTTP/2를 쓰더라도 게스트에게는 HTTP/1.1 바이트만 보인다.
- 다리를 지나는 연결의 클라이언트 인증서, 키 내보내기, 재협상은 실패한다(`ERR_NODE_LAYER_TLS_NOT_BRIDGED`). 게스트의 `ca`는 쓰이지 않는다.
- 기본 정책은 레지스트리의 `GET`, `HEAD`와 Google Fonts의 두 경로만 허락한다. `npm audit`, 로그인과 배포, 사설 레지스트리, git 의존성과 GitHub 타르볼, `node-gyp`의 헤더 내려받기는 정책을 넓히거나 `serverRelay`가 있어야 한다.
- 요청 본문은 32 MiB까지 모아 보낸다. 스트리밍 업로드는 없다.
- `content-encoding`을 붙여 압축 파일을 보내는 서버의 내려받기는 무결성이 깨진다.
- 미리보기가 만든 워커 안의 WebSocket은 커널로 가지 않는다.
- QUIC은 없다.

**Next.js와 묶음기**

- Turbopack은 커뮤니티 패키지 `@swissspidy/next-turbopack-wasi`로만 켤 수 있다. 패키지는 Next 릴리스마다 빌드되고, 마이너 판이 다르면 거부한다. 패키지의 판이 Next의 패치 판보다 뒤지면 `overrides`가 있어야 설치된다.
- Turbopack의 로더 워커(PostCSS, `turbopack.rules`)는 계층의 다리로 주 스레드의 바인딩을 쓴다(8.7절). 다리가 없으면 첫 페이지가 `○ Compiling / ...`에서 멈추고, 호스트 Node에서도 같다. 다리는 커널 밖의 Node에는 없다.
- Angular의 병렬 TypeScript 컴파일은 `NG_BUILD_PARALLEL_TS=0`으로 꺼야 한다. 포트 두 개를 `Atomics.wait`에 멈춘 Piscina 워커로 옮기는데, 포트는 엔진으로만 가므로 빌드가 `Building...`에서 멈춘다(8.7절).
- Vite 8의 `vite build`는 프로젝트에 `lightningcss-wasm`이 있어야 한다(Astro, SvelteKit, Nuxt, React Router).
- Turbopack의 수정 반영은 300 ms 폴링에 묶인다(12.2절).
- create-next-app 기본 템플릿은 webpack에서 `postcss.config.mjs`, `@tailwindcss/postcss`, `lightningcss-wasm`을 더해야 Tailwind가 동작한다. 템플릿은 Tailwind를 Turbopack 규칙에만 연결한다. Tailwind의 oxide wasm 판은 병렬 탐색이 Node의 WASI에서 파일을 찾지 못하므로, 매번 새 상태로 동기 탐색하는 설정이 필요하다(`tests/fixtures/next-default-app/README.md`).

**Node 계층**

- `async_hooks`의 프로미스 훅과 `v8.promiseHooks`는 불리지 않는다. Node의 `test-http2-*` 중 `async_hooks` 사건을 보는 테스트는 실패한다.
- 엔진이 직접 부르는 thenable의 `then`(비동기 함수가 thenable을 반환하거나 `then` 처리기가 thenable을 반환할 때)은 직전 컨텍스트 프레임에서 돈다. 동시에 진행 중인 `import()`가 여럿이면 모듈 최상위는 가장 나중 호출의 컨텍스트 프레임을 쓴다. 런타임 문자열의 간접 `eval`은 바꾸지 않는다. 엔진이 부르는 thenable에서 컨텍스트 프레임을 읽는 라이브러리가 나오면 다시 위험이 된다.
- `vm` 컨텍스트는 격리되지 않는다. 같은 영역의 스코프 앞에 객체를 둘 뿐이다.
- 같은 차례의 `setImmediate` 사이와 `process._tickCallback()` 안에서 `nextTick`의 순서가 Node와 다르다.
- `util.inspect`는 프로미스 상태와 프록시 대상을 보이지 못한다.
- 인스펙터, 힙 스냅샷, `NODE_DEBUG_NATIVE`, `v8` 엔진 API, QUIC, `node:sqlite`, Web Storage, 웹 잠금(`locks`)은 없다(8.5.2절의 자리만 있는 바인딩).
- OpenSSL 엔진은 읽히지 않고, 보안 힙이 없고, OpenSSL 설정 파일을 읽지 않는다.
- 아직 연결되지 않은 ES 모듈을 `require()`로 평가하면, 같은 모듈이 나중에 정적 `import`로 연결될 때 두 번째 인스턴스가 된다.
- 네이티브 애드온(`.node`)은 로드되지 않는다. 대체표에 없는 네이티브 전용 패키지는 동작하지 않는다.
- 암호는 호스트보다 느리다. 1024비트 DH 매개변수 생성이 오래 걸려 Node 테스트 일부가 시간을 넘긴다(12.4절).

**커널과 프로세스**

- `fork`, `clone`, `execve`가 없다. 프로세스는 `nuriteo_spawn`으로만 만든다. `fork`에 의존하는 JS 도구는 동작하지 않는다.
- 커널에 없는 호출은 `ENOSYS`다. 커널의 목록은 `packages/protocol/syscall-status.md`에 있다. `sendfile`, `splice`, `copy_file_range`, `pselect6`처럼 ELF 실행기가 커널 호출로 만들어 주는 것은 그 표에서 `ENOSYS`이고 riscv64 프로그램에만 있다(6.3절).
- wasm 실행기는 WASI preview 1 명령과 WALI 프로그램을 돌린다. WASI에는 작업 디렉터리, 프로세스 생성, 시그널 처리기, 소켓이 없다. WALI 쪽은 `posix_spawn`과 `vfork` 식 `fork`+`exec`로 자식을 만들고 git이 호스트와 같고(`pnpm test:wali-git`) Rust 프로그램도 돈다(`pnpm test:wali-rust`). 스레드가 있다. 일반 `fork`와 `epoll`이 아직 없다([G3 계획](virtual-kernel-g3.md) 4절, 5절). ELF 실행기는 riscv64 바이너리를 해석기로 돌린다. 진짜 `fork`와 `execve`, 스레드가 있다. 번역기와 페이지 보호가 있다([G4 계획](virtual-kernel-g4.md) 6절, [주소 공간](address-space.md) 8절).
- POSIX 타이머(`timer_create` 계열)와 간격 타이머(`setitimer`, `getitimer`)가 있다. 타이머는 단조 시계나 CPU 시간으로 간다. 벽시계로 만든 타이머의 절대 시각은 설정할 때 단조 시각으로 바꿔 둔다. 넘침(`timer_getoverrun`, `si_overrun`)은 시그널이 대기 중인 동안 다시 만료된 횟수까지 센다. `ITIMER_VIRTUAL`은 사용자 시간으로, `ITIMER_PROF`는 둘을 합한 시간으로 간다.
- 시스템 시간은 커널이 그 스레드의 호출을 처리한 시간이다. 호출을 받은 때부터 처리와 뒷정리를 마친 때까지 재고, 호출이 깨운 다른 호출을 이어서 처리한 시간도 깨운 쪽에 붙는다. 호출 안에서 기다리는 동안은 어느 시간도 가지 않는다. 스레드의 CPU 시간은 그 실행기가 처음 호출할 때부터 잰다(`execve`로 실행기가 바뀌면 새 실행기의 첫 호출부터). 그전은 호스트가 워커를 띄우는 시간이고 프로그램이 한 일이 아니다. 나머지 실행 시간이 사용자 시간이므로 둘의 합은 늘 CPU 시계와 같다. 호출을 커널 워커로 옮기는 시간과 실행기가 커널에 묻지 않고 답하는 호출(퓨텍스 등)의 시간은 사용자 시간으로 남는다. 깨어난 호출을 마저 처리하는 시간은 기다리던 스레드에는 사용자 시간으로 잡힌다. `times`, `getrusage`, `wait4`, `SIGCHLD`의 `si_utime`과 `si_stime`, `/proc/<pid>/stat`, `/proc/stat`, `cpu.stat`이 모두 이 값에서 나온다.
- 시스템 콜 없이 도는 JS 무한 루프는 `SIGINT`를 받지 못한다. `SIGKILL`만 끝낸다.
- 영속 `/`의 `statfs`는 장치에 남은 자리를 모르고 기계 메모리의 절반을 알린다. 장치가 차면 쓰기가 `ENOSPC`다.
- 한 프로젝트는 한 탭에서만 열린다. 두 번째 탭은 `held-elsewhere`를 받는다.
- 커밋 간격(1초) 사이에 탭이 죽으면 그 구간의 변경을 잃는다. 형식 판이 바뀌면 자동 이전 없이 부팅이 실패한다.
- 실행 중인 프로세스는 스냅샷할 수 없다.

**검증하지 못한 것**

- 서비스 워커의 강제 종료 뒤 복구는 확인했지만, Chrome의 실제 유휴 종료와 요청당 5분 제한은 시험하지 않았다(P4).

## 15. 택하지 않은 구조와 받아들인 절충

**택하지 않은 구조.**

- **커널을 공유 메모리로 각 워커에 올리기.** wasm 스레드로 빌드한 커널을 모든 프로세스 워커가 같은 메모리 위에 인스턴스화하고 시스템 콜을 함수 호출로 부르면 전송 비용이 0에 가깝다. 택하지 않은 이유는 셋이다. 커널 전체에 잠금이 필요하다. wasm 스레드용 표준 라이브러리 빌드가 안정 툴체인으로 되지 않는다(추론). 프로세스 워커가 커널 메모리를 직접 볼 수 있어 격리가 약해진다. 전송 왕복이 0.2 µs 아래(7.2절)라 얻는 것도 작다. 진입점이 `submit` 하나이므로 나중에 옮기는 길은 막히지 않는다.
- **자체 모양의 ABI.** 3절에 이유가 있다.
- **unkernel을 주 경로로 쓰기.** 모든 것이 고치지 않고 돌지만 JS가 10~70배 느리고 커널이 GPL-2.0이다.
- **실제 Node를 wasm으로 컴파일하기.** 호환성이 가장 높다. 이 방식을 쓰는 제품은 자체 컴파일러를 쓰고, 공개 도구로 V8 없는 Node를 빌드하는 길은 확인하지 못했다.
- **미리보기의 공유 링 버퍼.** 서비스 워커와 커널 워커가 같은 에이전트 클러스터에 있지 않고(추론), 메시지 방식과 차이가 측정되지 않았다(9.2절).
- **`credentialless` iframe.** OPFS가 페이지와 함께 사라진다(10.2절).

**받아들인 절충.**

- 커널 워커 하나가 모든 시스템 콜을 직렬로 처리한다. 대신 잠금이 없고 상태가 갈라질 길이 없다.
- Linux 구조체 배치를 JS에서도 쓴다. JS 쪽에 인코딩 비용이 생기지만 ABI가 하나다.
- 파일 메타데이터 전체를 메모리에 둔다. 대신 `stat`이 저장소에 가지 않는다.
- 해석이 디스크립터 조회보다 먼저라서 잘못된 인자가 둘인 호출의 오류 번호가 Linux와 다를 수 있다(5.4절).
- 커밋 간격 사이의 변경은 탭이 죽으면 잃는다. 대신 쓰기가 순차적이고 빠르다.
- 프로세스는 스냅샷하지 않는다.
