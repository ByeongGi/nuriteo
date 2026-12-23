# G3 계획: 다시 빌드한 프로그램을 커널 위에서 돌리기

가상 커널([설계](virtual-kernel.md))의 G3 단계, 곧 다시 빌드한 C와 Rust 프로그램(git 등)을 고치지 않고 돌리는 일의 계획과 진행 상태를 적는다. 끝난 단계는 설계 문서로 옮기고 여기서 지운다.

## 1. 범위

G3는 커널을 다시 만드는 일이 아니라 실행기를 하나 더 붙이는 일이다. 커널은 실행 파일의 앞머리가 `\0asm`이면 이미지를 wasm으로 표시한다(`crates/system-core/src/syscall/spawn.rs`). 프로세스마다 워커 하나, 동기 시스템 콜 채널이라는 전송 구조는 그대로 쓴다.

하지 않는 것: 일반 `fork`, 쓰기 가능한 공유 `mmap`, 동적 링킹(`dlopen`), pthread. 필요한 프로그램이 나오면 그때 넣는다. CPU 번역기(G4)는 이 계획 밖이다.

## 2. ABI 두 갈래

| | WASI preview 1 | Linux 시스템 콜 |
|---|---|---|
| 툴체인 | 있는 그대로 쓴다. `rustc --target wasm32-wasip1`, wasi-sdk | wasm32용 musl 포트를 만들어야 한다 |
| 커널 쪽 구현 | 있다. uvwasi를 시스템 콜 위로 옮긴 `packages/process-runtime/src/wasi/preview1.ts` | 가져오기 `syscall(nr, a0..a5)` 하나. 인자 복사는 `packages/protocol/syscalls.json`에서 생성한다 |
| 프로세스 생성 | 없다 | `nuriteo_spawn` |
| 시그널 처리기, 소켓 | 없다 | 있다 |
| 작업 디렉터리 | 없다(4절) | 있다 |

1단계는 WASI로 실행기의 배선(이미지 분기, 로딩, 수명, 시험 틀)을 검증한다. 2단계부터 Linux ABI를 붙인다. 설계 문서 3절이 의도한 길은 Linux ABI이고, git은 그쪽이어야 돈다. 1단계에서 만든 배선은 두 ABI가 함께 쓴다.

## 3. 단계

| 단계 | 목표 | 완료 조건 | 상태 |
|---|---|---|---|
| 1 | wasm 실행기 배선. WASI 명령이 프로세스로 돈다 | ripgrep이 터미널에서 호스트와 같은 출력을 내고, 파이프와 `^C`가 동작한다 | Node 호스트, Chrome의 실험 하네스, Studio 터미널에서 동작한다. ripgrep의 고정 시험과 시작 비용 측정이 남았다(4절) |
| 2 | Linux ABI와 libc. `fork` 없는 C 프로그램 | 소켓과 시그널 처리기를 쓰는 C 프로그램이 호스트 Linux와 같은 결과를 낸다 | 시작하지 않았다 |
| 3 | 프로세스 생성과 파일 `mmap` | C 프로그램이 자식을 띄우고 파이프로 결과를 받는다 | 시작하지 않았다 |
| 4 | git | `init`, `add`, `commit`, `log`, `diff`, 로컬 `clone`이 호스트 git과 같다 | 시작하지 않았다 |

### 2단계에서 할 일

- 실행기에 `syscall` 가져오기를 더한다. 시스템 콜 표가 인자마다 종류, 방향, 크기를 가지므로 wasm 메모리와 프레임 사이의 복사 코드를 생성한다.
- wasm32용 musl 포트. 포인터가 32비트라 aarch64 배치와 어긋나는 구조체(`stat`, `iovec`, `epoll_event` 등)는 libc에서 맞춘다. 커널의 ABI는 바꾸지 않는다.
- 익명 `mmap`, `munmap`, `brk`는 libc가 wasm 메모리 안에서 처리한다.
- 시그널 처리기는 Node 계층처럼 시스템 콜 경계에서 `nuriteo_sigtake`로 꺼내 부른다.

### 3단계에서 할 일

- libc의 `posix_spawn`을 `nuriteo_spawn`에 잇는다. `fork` 뒤 곧바로 `exec`하는 패턴은 `vfork` 식으로 흉내 낸다.
- 파일 `mmap`은 읽어서 복사하는 읽기 전용 매핑부터 한다.
- `flock`, `pselect6`, `copy_file_range` 등은 커널의 `ENOSYS` 카운터로 실제로 불리는 것만 더한다. 각각 Linux 대조 스크립트와 함께 넣는다.

### 4단계에서 할 일

- git을 2, 3단계의 툴체인으로 빌드한다.
- 바이너리 배포. `Kernel::install_program`은 자리 표시 파일만 놓으므로, 실제 바이트를 `/usr/bin`에 두는 경로와 컴파일된 모듈의 캐시가 필요하다.
- 원격 저장소와의 통신은 중계 정책(설계 문서 9.1절)의 결정이 먼저다.

## 4. 1단계의 현재 상태

**동작.** 실행 권한이 있는 wasm 파일을 `nuriteo_spawn`하면 프로세스로 돈다.

- 커널 호스트가 wasm 이미지를 더는 `ENOEXEC`로 거부하지 않는다(`packages/browser-host/src/kernel/worker-runner.ts`의 `refuseUnknown`). ELF는 계속 거부한다.
- 실행기가 이미지 종류로 갈라 wasm을 `wasmProgram`에 넘긴다(`packages/process-runtime/src/runner.ts`, `wasm-runner.ts`). 파일을 커널에서 읽어 컴파일하고, WASI 가져오기를 잇고, `_start`를 부른다. 가져오기가 preview 1 밖이거나, 메모리나 `_start`가 없으면 이유를 표준 오류에 쓰고 126으로 끝난다.
- `proc_exit`는 `exit_group`이다. 트랩은 메시지를 표준 오류에 쓰고 `SIGABRT`로 끝난다.
- uvwasi 포트는 `packages/process-runtime/src/wasi/preview1.ts`로 옮겼고, Node의 `internalBinding('wasi')`(`packages/node-layer/src/bindings/wasi.ts`)는 그 위의 얇은 층이 됐다. 포트가 프로세스에 요구하는 것은 `WasiHost`(시스템 콜, 시계, 종료) 하나다.

**시험.** `packages/process-runtime/test/wasm.test.ts`가 `pnpm test:processes`에서 돈다. 픽스처는 `tests/fixtures/wasi-probe/probe.rs`이고, 시험이 `rustc`로 WASI판과 호스트판을 함께 빌드해 인자, 환경, 표준 입력, 없는 파일의 출력과 종료 코드를 서로 비교한다. 상대 경로와 절대 경로의 파일 입출력, 디렉터리 목록, 종료 코드, 트랩, 시스템 콜 없이 도는 루프의 `SIGINT`, WASI 명령이 아닌 모듈의 거부도 확인한다. Chrome에서는 `pnpm test:processes-chrome`(`tests/system/browser/processes.test.ts`)이 같은 픽스처로 `echo | probe.wasm upper`의 파이프와 도는 루프의 `SIGINT`를 확인한다. Studio의 제품 경로(묶은 프로세스 워커, 런타임 출처의 CSP, PTY)는 `pnpm --filter @nuriteo/web test:kernel-wasm-browser`(`apps/web/test/runtime/kernel-wasm-browser.test.ts`, `pnpm test:kernel-terminal-chrome`에 포함)가 확인한다. 터미널에서 경로로 실행해 셸 파이프로 출력을 넘기고, 파이프에서 읽고, 상대 경로로 프로젝트 파일을 읽고, 도는 프로그램을 `^C`로 끝낸다(상태 130). 픽스처 빌드는 `tests/fixtures/wasi-probe/build.ts`가 맡는다. WASI 빌드에는 `rust-toolchain.toml`이 적은 `wasm32-wasip1` 대상이 필요하다.

ripgrep 14.1.1을 `cargo install --target wasm32-wasip1`로 빌드해(21.5 MB) Node 호스트의 커널에서 돌렸다(2026-12-23, 손으로 한 번). `--version`, 작업 디렉터리와 절대 경로의 검색, `--files`, 일치 없음의 종료 코드 1이 같은 판의 호스트 ripgrep과 같았다. 저장소의 시험에는 넣지 않았다. 고정된 바이너리를 시험 입력으로 두는 방법(설계 문서 13.3절)을 정한 뒤 넣는다.

**확인하지 않은 것.**

- ripgrep의 고정 시험. Studio 시험은 `NURITEO_RG_WASM`이 가리키는 ripgrep을 받을 때만 돌린다. 2026-12-23에 14.1.1의 `wasm32-wasip1` 빌드로 한 번 통과했다.
- 시작 시간과 주소 공간. wasm 메모리 하나가 약 8 GiB를 예약하므로(설계 문서 12.7절) 동시에 뜨는 wasm 프로세스 수에 상한이 있다. 컴파일 시간과 함께 Chrome에서 재야 한다.

**알려진 제약.**

- **작업 디렉터리가 없다.** WASI preview 1에는 현재 디렉터리가 없고, wasi-libc는 모든 경로의 앞 `/`와 `./`를 떼고 이름이 가장 길게 맞는 미리 연 디렉터리를 고른다. 그래서 실행기는 `/`의 디렉터리마다 자기 이름으로, 작업 디렉터리를 `.`으로 미리 연다. 절대 경로와 상대 경로가 모두 열리지만, 첫 요소가 `/`의 디렉터리 이름과 같은 상대 경로(`/workspace`에서 `tmp/x`)는 `/tmp/x`로 열린다. 작업 디렉터리 밖으로 나가는 `../x`는 거부된다. 사용자가 읽을 수 없는 디렉터리(`/root`)는 미리 열지 않는다. Linux ABI(2단계)에서 사라지는 제약이다.
- **프로그램 전체를 메모리로 읽는다.** 호출 하나가 1 MiB까지라 나눠 읽고, 컴파일된 모듈은 캐시하지 않는다. 같은 프로그램을 다시 띄우면 다시 읽고 컴파일한다.
- **`PATH`에 놓는 방법이 없다.** `/usr/bin`에는 프로세스가 쓸 수 없으므로 지금은 `./rg.wasm`처럼 경로로 실행한다.
- 시그널 처리기, 소켓, 프로세스 생성은 WASI preview 1에 없다.
