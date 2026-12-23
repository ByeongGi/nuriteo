# G3 계획: 다시 빌드한 프로그램을 커널 위에서 돌리기

가상 커널([설계](virtual-kernel.md))의 G3 단계, 곧 다시 빌드한 C와 Rust 프로그램(git 등)을 고치지 않고 돌리는 일의 계획과 진행 상태를 적는다. 끝난 단계는 설계 문서로 옮기고 여기서 지운다.

## 1. 범위

G3는 커널을 다시 만드는 일이 아니라 실행기를 하나 더 붙이는 일이다. 커널은 실행 파일의 앞머리가 `\0asm`이면 이미지를 wasm으로 표시한다(`crates/system-core/src/syscall/spawn.rs`). 프로세스마다 워커 하나, 동기 시스템 콜 채널이라는 전송 구조는 그대로 쓴다.

하지 않는 것: 일반 `fork`, 쓰기 가능한 공유 `mmap`, 동적 링킹(`dlopen`). 필요한 프로그램이 나오면 그때 넣는다. CPU 번역기(G4)는 이 계획 밖이다.

## 2. ABI 두 갈래

| | WASI preview 1 | Linux 시스템 콜(WALI) |
|---|---|---|
| 툴체인 | 있는 그대로 쓴다. `rustc --target wasm32-wasip1`, wasi-sdk | 있는 것을 쓴다. clang의 `wasm32-unknown-linux-muslwali` 대상과 wali-musl. libc는 `tooling/wali/toolchain.ts`가 소스에서 빌드한다 |
| 커널 쪽 구현 | 있다. uvwasi를 시스템 콜 위로 옮긴 `packages/process-runtime/src/wasi/preview1.ts` | 있다. `packages/process-runtime/src/wali/host.ts`가 시스템 콜마다 가져오기 `wali.SYS_<이름>`을 낸다 |
| 프로세스 생성 | 없다 | `posix_spawn`과, `vfork` 식으로 흉내 낸 `fork`+`exec`가 `nuriteo_spawn`을 부른다 |
| 시그널 처리기 | 없다 | 있다 |
| 소켓 | 없다 | 있다 |
| 작업 디렉터리 | 없다(4절) | 있다 |

1단계는 WASI로 실행기의 배선(이미지 분기, 로딩, 수명, 시험 틀)을 검증한다. 2단계부터 Linux ABI를 붙인다. 설계 문서 3절이 의도한 길은 Linux ABI이고, git은 그쪽이어야 돈다. 1단계에서 만든 배선은 두 ABI가 함께 쓴다.

**Linux ABI는 새로 정하지 않고 WALI를 쓴다.** WALI(WebAssembly Linux Interface, <https://github.com/arjunr2/WALI>)는 Linux 시스템 콜을 이름으로 가져오는 wasm32 ABI다. musl 포트(wali-musl)가 있고, clang 23과 rustc(`wasm32-wali-linux-musl`, 3등급)에 대상이 들어가 있다. 처음 계획은 musl 포트를 직접 만들고, 가져오기 `syscall(nr, a0..a5)` 하나를 두고, 구조체를 libc에서 맞추는 것이었다. 있는 포트를 쓰면 libc와 컴파일러 대상을 만들 일이 없어지고, 남이 빌드한 WALI 프로그램도 돈다. 대가는 변환이 실행기로 온다는 것이다. WALI의 번호, 플래그, `struct stat`은 x86-64의 것이고 커널은 aarch64의 것이다.

| WALI의 정의 | 실행기가 하는 일 |
|---|---|
| `long`은 64비트, 포인터와 `size_t`는 32비트 | `iovec`, `msghdr`, `k_sigaction`처럼 포인터가 든 구조체를 다시 짠다 |
| x86-64에만 있는 호출(`open`, `stat`, `pipe`, `dup2`, `poll`) | `*at` 꼴과 `pipe2`, `dup3`, `ppoll`로 부른다 |
| x86-64의 `struct stat`(144바이트)과 묶인(packed) `epoll_event` | 커널의 값으로 다시 쓴다 |
| `O_DIRECTORY`와 `O_DIRECT`, `O_NOFOLLOW`와 `O_LARGEFILE`의 값이 aarch64와 서로 바뀌어 있다 | `open`, `fcntl`, `pipe2`, `dup3`에서 바꾼다 |
| `mmap`, `munmap`, `mremap`, `brk`는 엔진의 일 | wasm 메모리 안의 할당기가 한다(5절) |
| 인자는 `__cl_get_argc` 등으로, 환경은 파일 이름(`__get_init_envfile`)으로 받는다 | 환경 파일은 실행기가 직접 내준다(5절) |
| 시그널 처리기는 함수 표의 번호다. `SIG_IGN`은 -2다 | 내보낸 `__indirect_function_table`에서 꺼내 부른다 |

## 3. 단계

| 단계 | 목표 | 완료 조건 | 상태 |
|---|---|---|---|
| 1 | wasm 실행기 배선. WASI 명령이 프로세스로 돈다 | ripgrep이 터미널에서 호스트와 같은 출력을 내고, 파이프와 `^C`가 동작한다 | 끝났다. 남은 측정은 4절에 있다 |
| 2 | Linux ABI와 libc. `fork` 없는 C 프로그램 | 소켓과 시그널 처리기를 쓰는 C 프로그램이 호스트 Linux와 같은 결과를 낸다 | 끝났다. 남은 것은 5절에 있다 |
| 3 | 프로세스 생성과 파일 `mmap` | C 프로그램이 자식을 띄우고 파이프로 결과를 받는다 | 완료 조건은 충족했다(`posix_spawn`, 5절). 레코드 잠금도 들어갔다 |
| 4 | git | `init`, `add`, `commit`, `log`, `diff`, 로컬 `clone`이 호스트 git과 같다 | 완료 조건은 충족했다(6절). 원격 전송과 설치 경로가 남았다 |

### 3단계에서 할 일

- `fork` 뒤 곧바로 `exec`하는 패턴의 흉내는 끝났다(5절). 일반 `fork`(자식이 `exec` 없이 계속 도는 것)는 하지 않는다.
- `fork` 없는 `execve`. 자식을 띄우고 기다렸다가 그 상태로 끝나는 흉내는 pid가 바뀐다. 정하지 않았다.
- 파일 `mmap`은 읽어서 복사하는 읽기 전용 매핑부터 한다.
- `flock`, `pselect6`, `copy_file_range` 등은 커널의 `ENOSYS` 카운터로 실제로 불리는 것만 더한다. 각각 Linux 대조 스크립트와 함께 넣는다.
- `fcntl`의 레코드 잠금(`F_GETLK`, `F_SETLK`, `F_SETLKW`)은 커널에 있다(5절). `flock`과 `F_OFD_*` 잠금은 없다.
- `setjmp`와 `longjmp`는 끝났다(5절).

### 4단계에서 할 일

- git의 빌드와 로컬 작업은 끝났다(6절).
- `push`, `fetch`, `file://` clone은 스레드가 들어가면서 된다(5절, 6절).
- 바이너리 배포. `Kernel::install_program`은 자리 표시 파일만 놓으므로, 실제 바이트를 `/usr/bin`에 두는 경로와 컴파일된 모듈의 캐시가 필요하다.
- 원격 저장소와의 통신은 중계 정책(설계 문서 9.1절)의 결정이 먼저다.

## 4. 1단계의 현재 상태

**동작.** 실행 권한이 있는 wasm 파일을 `nuriteo_spawn`하면 프로세스로 돈다.

- 커널 호스트가 wasm 이미지를 더는 `ENOEXEC`로 거부하지 않는다(`packages/browser-host/src/kernel/worker-runner.ts`의 `refuseUnknown`). ELF는 계속 거부한다.
- 실행기가 이미지 종류로 갈라 wasm을 `wasmProgram`에 넘긴다(`packages/process-runtime/src/runner.ts`, `wasm-runner.ts`). 파일을 커널에서 읽어 컴파일하고, WASI 가져오기를 잇고, `_start`를 부른다. 가져오기가 preview 1 밖이거나, 메모리나 `_start`가 없으면 이유를 표준 오류에 쓰고 126으로 끝난다.
- `proc_exit`는 `exit_group`이다. 트랩은 메시지를 표준 오류에 쓰고 `SIGABRT`로 끝난다.
- uvwasi 포트는 `packages/process-runtime/src/wasi/preview1.ts`로 옮겼고, Node의 `internalBinding('wasi')`(`packages/node-layer/src/bindings/wasi.ts`)는 그 위의 얇은 층이 됐다. 포트가 프로세스에 요구하는 것은 `WasiHost`(시스템 콜, 시계, 종료) 하나다.

**시험.** `packages/process-runtime/test/wasm.test.ts`가 `pnpm test:processes`에서 돈다. 픽스처는 `tests/fixtures/wasi-probe/probe.rs`이고, 시험이 `rustc`로 WASI판과 호스트판을 함께 빌드해 인자, 환경, 표준 입력, 없는 파일의 출력과 종료 코드를 서로 비교한다. 상대 경로와 절대 경로의 파일 입출력, 디렉터리 목록, 종료 코드, 트랩, 시스템 콜 없이 도는 루프의 `SIGINT`, WASI 명령이 아닌 모듈의 거부도 확인한다. Chrome에서는 `pnpm test:processes-chrome`(`tests/system/browser/processes.test.ts`)이 같은 픽스처로 `echo | probe.wasm upper`의 파이프와 도는 루프의 `SIGINT`를 확인한다. Studio의 제품 경로(묶은 프로세스 워커, 런타임 출처의 CSP, PTY)는 `pnpm --filter @nuriteo/web test:kernel-wasm-browser`(`apps/web/test/runtime/kernel-wasm-browser.test.ts`, `pnpm test:kernel-terminal-chrome`에 포함)가 확인한다. 터미널에서 경로로 실행해 셸 파이프로 출력을 넘기고, 파이프에서 읽고, 상대 경로로 프로젝트 파일을 읽고, 도는 프로그램을 `^C`로 끝낸다(상태 130). 픽스처 빌드는 `tests/fixtures/wasi-probe/build.ts`가 맡는다. WASI 빌드에는 `rust-toolchain.toml`이 적은 `wasm32-wasip1` 대상이 필요하다.

ripgrep은 판을 고정해 호스트와 대조한다. `pnpm build:wasi-ripgrep`(`tests/fixtures/wasi-ripgrep/build.ts`)이 crates.io의 ripgrep 14.1.1을 자기 잠금 파일(`--locked`)로 WASI판과 호스트판 둘 다 빌드하고, `pnpm test:wasi-ripgrep`(`packages/process-runtime/test/wasm-ripgrep.test.ts`)이 같은 트리에서 아홉 가지 호출의 출력과 종료 코드를 비교한다. 작업 디렉터리와 절대 경로의 검색, `--files`, `--hidden`, 한글 파일 이름과 패턴, `--json`, 없는 경로(종료 2), 일치 없음(종료 1)이다. 없는 경로의 OS 오류 문구와 `--json`의 경과 시간은 정규화한다. 빌드가 없으면 시험은 고칠 명령을 말하고 실패한다. Studio 시험은 빌드된 ripgrep이 있으면 터미널에서도 돌린다. CI는 `Runtime and browser` 작업에서 빌드하고 둘 다 돌린다.

**시작 비용.** `WASM=1 pnpm bench:spawn-cost`가 Chrome에서 `nuriteo_spawn`부터 `wait4`까지를 잰다. 2026-12-23, 10코어 Apple Silicon, 부하 평균 2.0~3.9, 15회씩 3묶음의 중앙값이다. 같은 실행의 `true`와 `node -e 0`을 함께 적는다.

| 프로그램 | 크기 | 따뜻한 시작 | 차가운 시작 |
|---|---|---|---|
| `probe.wasm args` | 2.2 MB | 6.4 ms | 7.7 ms |
| `rg.wasm --files` | 21.5 MB(디버그 정보 포함) | 19.6 ms | 24.0 ms |
| `true` | | 2.1 ms | 3.3 ms |
| `node -e 0` | | 22.8 ms | 24.5 ms |

실행마다 파일을 읽고 컴파일하는데도 ripgrep이 `node -e 0`보다 빨리 시작한다. 그래서 컴파일된 모듈의 캐시는 지금 급하지 않다.

**확인하지 않은 것.**

- 주소 공간. wasm 메모리 하나가 약 8 GiB를 예약하므로(설계 문서 12.7절) 동시에 뜨는 wasm 프로세스 수에 상한이 있다. 몇 개까지 뜨는지는 재지 않았다.

**알려진 제약.**

- **작업 디렉터리가 없다.** WASI preview 1에는 현재 디렉터리가 없고, wasi-libc는 모든 경로의 앞 `/`와 `./`를 떼고 이름이 가장 길게 맞는 미리 연 디렉터리를 고른다. 그래서 실행기는 `/`의 디렉터리마다 자기 이름으로, 작업 디렉터리를 `.`으로 미리 연다. 절대 경로와 상대 경로가 모두 열리지만, 첫 요소가 `/`의 디렉터리 이름과 같은 상대 경로(`/workspace`에서 `tmp/x`)는 `/tmp/x`로 열린다. 작업 디렉터리 밖으로 나가는 `../x`는 거부된다. 사용자가 읽을 수 없는 디렉터리(`/root`)는 미리 열지 않는다. Linux ABI(2단계)에서 사라지는 제약이다.
- **프로그램 전체를 메모리로 읽는다.** 호출 하나가 1 MiB까지라 나눠 읽고, 컴파일된 모듈은 캐시하지 않는다. 같은 프로그램을 다시 띄우면 다시 읽고 컴파일한다. 비용은 위의 표와 같다.
- **`PATH`에 놓는 방법이 없다.** `/usr/bin`에는 프로세스가 쓸 수 없으므로 지금은 `./rg.wasm`처럼 경로로 실행한다.
- 시그널 처리기, 소켓, 프로세스 생성은 WASI preview 1에 없다.

## 5. 2단계의 현재 상태

**동작.** `wali`에서만 가져오는 wasm 모듈은 WALI 프로그램으로 돈다(`packages/process-runtime/src/wasm-runner.ts`의 `isWali`). 그 밖의 모듈은 전처럼 WASI 명령이다.

- **시스템 콜.** `packages/process-runtime/src/wali/host.ts`가 호출 118개를 커널의 시스템 콜로 옮긴다. 셋(`nuriteo_spawn`, `nuriteo_fork`, `nuriteo_fork_exit`)은 Linux의 것이 아니고 아래의 프로세스 생성에 쓴다. 소켓 주소의 배치는 커널과 같아 그대로 넘긴다. 결과는 값이거나 `-errno`다. 모듈이 가져오는 그 밖의 `SYS_*`는 `-ENOSYS`를 돌려준다. libc가 쓰지 않는 호출까지 가져오기 때문이다. 메모리 밖을 가리키는 포인터는 `EFAULT`다.
- **메모리.** `mmap`은 모듈의 처음 크기 위쪽에서 4 KiB 쪽 단위로 자리를 준다(`wali/arena.ts`). 모자라면 wasm 메모리를 키우고, 풀린 쪽은 0으로 채워 다시 준다. `brk`는 움직이지 않는다. musl의 할당기는 그러면 `mmap`으로 넘어간다. `mprotect`와 `msync`는 할 일이 없다. 파일을 `MAP_PRIVATE`으로 매핑하면 읽어서 복사한다.
- **환경.** libc는 시작할 때 엔진이 알려 준 파일을 `access`, `open`, `fstat`, `mmap`으로 읽는다. 실행기는 `/dev/null/wali-env`라는 이름을 알려 주고 그 네 호출을 직접 처리한다. 존재할 수 없는 경로라 가려지는 파일이 없고, 환경이 디스크에 쓰이지 않는다. 디스크립터 번호는 `/dev/null`을 열어 채운다. 줄바꿈이 든 값은 이 형식으로 전할 수 없다.
- **시그널.** `rt_sigaction`은 커널에 처리기를 등록하고, 실행기가 시스템 콜 경계에서 꺼내 함수 표의 그 번호를 부른다. Node 계층과 같은 경로다(`Signals`). 마스크, 무시, 기본 동작은 커널의 것이다. `SA_SIGINFO` 처리기는 `siginfo_t`를 받는다.
- **종료.** `__proc_exit`와 `exit_group`은 프로세스를 끝낸다. 트랩은 메시지를 쓰고 `SIGABRT`로 끝난다.

**시험.** libc 없이 `wali` 가져오기를 직접 부르는 C 프로그램(`tests/fixtures/wali-probe/probe.c`)이 픽스처다. 서명과 구조체 배치는 WALI 규격(`spec/wali/spec`)에서 옮겼다. `pnpm build:wali-probe`가 wasi-sdk 34를 SHA-256으로 고정해 받아(약 180 MB, `target/wali-toolchain`) 컴파일한다. `pnpm test:wali`(`packages/process-runtime/test/wali.test.ts`)가 15가지를 확인하고, 프로그램이 찍은 값을 시험이 자기 시스템 콜로 얻은 커널의 값과 비교한다. 다루는 것은 인자, 환경, `stat` 세 가지, 파일과 디렉터리, `*at` 호출, 바뀐 `open` 플래그, 파이프와 `poll`, 매핑, 시그널 처리기와 마스크, 시계, 한 스레드의 `futex`, `ENOSYS`, `EFAULT`, `SIGINT`다. 할당기는 `packages/process-runtime/test/wali-arena.test.ts`가 따로 본다(`pnpm test:processes`). Chrome에서는 `pnpm test:processes-chrome`이 빌드된 프로브로 환경, 매핑, 시그널 처리기를 돌리고, Studio 터미널에서는 `pnpm test:kernel-terminal-chrome`이 환경, 작업 디렉터리, 시그널 처리기, `^C`를 본다. 프로브가 없으면 두 시험은 그 부분을 건너뛰고, CI는 먼저 빌드한다.

**libc와 호스트 대조.** `tooling/wali/toolchain.ts`가 wali-musl을 고정한 커밋(`243ec00c3ffb`)에서 받아 패치 넷을 얹고 wasi-sdk의 clang으로 빌드한다. 10초쯤 걸리고 `target/wali-toolchain`에 sysroot가 남는다. 첫 패치(`tooling/wali/wali-musl-exit.patch`)는 `_start`가 `main`이 돌아온 뒤 `exit()`를 거치게 한다. 원본은 `__proc_exit`를 바로 불러 stdio 버퍼와 `atexit` 처리기를 건너뛰고, 표준 출력이 터미널이 아니면 첫 줄 뒤의 출력이 사라진다.

완료 조건의 시험은 `tests/fixtures/wali-libc/probe.c`다. 이식 가능한 C 프로그램 하나를 그 sysroot와 호스트의 `cc`로 각각 빌드하고(`pnpm build:wali-probe`), `packages/process-runtime/test/wali-libc.test.ts`가 22가지 실행의 출력과 끝난 방식을 비교한다(`pnpm test:wali`). 인자, 환경, 표준 입력, stdio와 파일, 디렉터리 읽기, 80 MB의 `malloc`, `sigaction`과 `siginfo_t`와 마스크, 파이프와 `poll`, 소켓(짝 소켓, Unix와 TCP 루프백의 듣기, 연결, 받기, 옵션, `shutdown`), 시계, `printf`와 libm, `atexit`, `abort`다. 로컬 호스트는 macOS이고 CI의 호스트가 Linux다.

**프로세스 생성.** 둘째 패치(`tooling/wali/wali-musl-spawn.patch`)가 wali-musl의 `posix_spawn`을 바꾼다. 원본은 `clone`으로 메모리를 나눠 쓰는 자식을 만들고 그 안에서 파일 동작과 `execve`를 한다. wasm 인스턴스는 복제할 수 없으므로, 바꾼 판은 파일 동작과 속성을 그대로 가져오기 `wali.SYS_nuriteo_spawn`에 넘기고 호스트가 커널의 `nuriteo_spawn`으로 옮긴다. 실패는 `posix_spawn`의 반환값으로 바로 온다. `posix_spawnp`의 `PATH` 탐색은 libc 안에서 후보마다 이 호출을 해 본다. `system`과 `popen`은 `posix_spawn` 위에 있어 그대로 된다. 무시하도록 둔 시그널은 자식에 이어지고, 호스트는 처음 묻는 시그널의 처분을 커널에서 읽는다. 스케줄링 속성과 `POSIX_SPAWN_RESETIDS`는 무시한다.

시험은 같은 프로브의 `spawn`과 `shell`이다. 자기 자신을 자식으로 띄워 물려준 표준 출력, 따로 준 환경, 종료 코드, 시그널로 끝난 상태, 없는 프로그램, 파일 동작(파일을 표준 입력으로 열고 파이프를 표준 출력으로), 시그널 마스크와 기본값 속성, `PATH` 탐색을 호스트와 비교한다. `shell`은 `system`과 양방향 `popen`이다.

**`setjmp`와 `longjmp`.** wali-musl은 이 둘을 엔진의 가져오기로 두는데, JavaScript 엔진은 가져오기 안에서 wasm 스택을 되감을 수 없다. 셋째 패치(`tooling/wali/wali-musl-setjmp.patch`)가 둘을 보통 함수로 선언하고, 툴체인이 libc와 모든 프로그램을 `-mexception-handling -mllvm -wasm-enable-sjlj`로 빌드한다. 컴파일러가 `setjmp` 호출을 wasm 예외의 `catch`로, `longjmp`를 `throw`로 바꾸고, 그 변환이 부르는 런타임 세 함수가 패치로 libc에 들어간다. 호스트는 관여하지 않는다. 시그널 처리기에서 뛰어나와도 마스크가 복구된다. 처리기를 부른 쪽(`Signals`)이 예외가 지나갈 때도 마스크를 되돌리기 때문이다. `sigsetjmp`의 둘째 인자는 보지 않는다. 프로브의 `jump`가 깊은 호출에서의 반복 점프, 값 0의 점프, 처리기에서의 점프 두 번을 호스트와 비교한다.

**`fork`와 `exec`.** 넷째 패치(`tooling/wali/wali-musl-fork.patch`)가 `fork`와 `vfork`를 `setjmp`를 감싼 매크로로 바꾼다. 처음에는 0을 돌려주고 호스트를 자식 상태로 둔다. 자식은 부모의 인스턴스에서 계속 돌고, 호스트는 자식이 디스크립터, 작업 디렉터리, 시그널에 하는 일을 실행하지 않고 모아 둔다(아는 한계 참고). 자식이 `execve`를 부르면 호스트가 모아 둔 것과 함께 `nuriteo_spawn`으로 새 프로세스를 만들고 pid를 돌려주며, libc가 `longjmp`로 `fork`의 자리로 돌아가 부모에게 그 pid를 준다. `execve`가 실패하면 자식 상태가 이어져서, 자식이 오류를 파이프에 쓰고 `_exit`하는 관용구가 그대로 된다. `exec` 없는 `_exit(n)`은 `/bin/sh -c 'exit n'`이 자식 자리를 대신해, 부모의 `waitpid`가 그 상태를 본다. 프로브의 `fork`가 `exec`, 파이프와 `chdir` 뒤의 `exec`, 실패한 `exec`를 알리는 close-on-exec 파이프, `exec` 없는 `_exit`, `fork`와 `exec` 사이에 바꾼 시그널, `vfork`와 `execlp`를 호스트와 비교한다.

**스레드.** 스레드는 같은 모듈의 인스턴스 하나를 같은 메모리 위에 더 만든 것이고, 자기 워커에서 돈다. 커널에는 Node의 `worker_threads`를 위해 만든 태스크와 스레드 워커의 경로가 있어 그것을 쓴다(설계 문서 8.7절).

- 메모리는 모듈이 정의하지 않고 가져온다(`--import-memory=wali,memory`). 실행기가 모듈의 가져오기 절에서 크기를 읽어 공유 메모리를 만들고, 스레드에는 컴파일된 모듈과 그 메모리를 넘긴다. 메모리를 내보내기만 하는 모듈(남이 빌드한 것)은 스레드를 만들 수 없고 `pthread_create`가 `EAGAIN`이다.
- `pthread_create`는 wali-musl이 `__wasm_thread_spawn`을 부르는 데서 온다. 호스트는 스레드 워커를 청하고, 그 워커가 자기 태스크 id를 공유 칸에 적을 때까지 기다려 그 값을 돌려준다. 그래서 libc가 아는 tid가 커널의 것이다. 스레드는 libc의 시작 함수(`__wasm_thread_start_libc`)로 들어가 스택과 TLS를 잡는다.
- `futex`는 그 메모리에 대한 `Atomics.wait`와 `Atomics.notify`다. 커널은 프로그램의 메모리를 읽을 수 없으므로 커널의 `futex`를 쓰지 않는다. 기다리는 동안 50 ms마다 시스템 콜을 하나 해서 시그널을 받고 종료에 응한다. `FUTEX_REQUEUE`는 옮길 대기자를 깨우는 것으로 대신한다. `FUTEX_WAKE_OP`와 우선순위 상속 계열은 `ENOSYS`다.
- `mmap`의 할당기 상태는 공유 버퍼에 두고 잠금으로 지킨다. 스레드마다 호스트가 따로 있기 때문이다.
- 스레드의 `exit`는 그 스레드만, `exit_group`은 프로세스를 끝낸다.

프로브의 `threads`가 뮤텍스로 지킨 카운터(스레드 넷, 2만 번씩), 스레드별 저장소, 스레드 안의 `malloc`, 조건 변수로 강제한 순서, `read`에 멈춘 스레드를 다른 스레드의 `write`로 깨우는 것을 호스트와 비교한다.

**Rust.** rustc의 `wasm32-wali-linux-musl` 대상은 3등급이라 표준 라이브러리가 배포되지 않는다. `tests/fixtures/wali-rust/build.ts`가 날짜로 고정한 nightly(`nightly-2026-12-20`)와 `-Zbuild-std`로 표준 라이브러리까지 빌드하고, 이 절의 sysroot에 링크한다(`pnpm build:wali-rust`, 처음에 10초쯤). rustc가 가진 musl 시작 코드 대신 sysroot의 `crt1.o`를 걸고, 메모리는 C와 같이 가져오게 한다. 표준 라이브러리가 역추적을 위해 찾는 unwinder는 이 대상에 없어서 `tooling/wali/unwind.c`의 두 함수가 대신한다. 역추적은 프레임을 찾지 못한다.

`packages/process-runtime/test/wali-rust.test.ts`가 같은 소스의 호스트 빌드와 10가지 실행을 비교한다(`pnpm test:wali-rust`). 인자, 환경, 표준 입력, `std::fs`, 컬렉션과 정렬과 실수 서식, `Mutex`와 채널을 쓰는 스레드, `std::process::Command`(출력 받기, 파이프로 입력 주기, 종료 코드, 환경), 종료 코드, panic(`abort`)이다. `Command`는 libc의 `posix_spawn`으로 간다. Chrome에서는 `files`, `threads`, `spawn` 셋을 돌려 출력을 확인한다.

**레코드 잠금.** `fcntl`의 `F_GETLK`, `F_SETLK`, `F_SETLKW`는 커널의 잠금 표(`crates/system-core/src/vfs/locks.rs`)로 간다. 잠금은 inode의 바이트 범위에 걸리고 주인은 프로세스다. 한 프로세스의 잠금끼리는 부딪치지 않고 새 잠금이 같은 바이트의 옛 것을 바꾼다. 프로세스가 그 파일의 디스크립터를 어느 것이든 닫으면 그 파일에 건 잠금이 모두 풀리고, 끝나면 전부 풀린다. 자식은 물려받지 않는다. `F_SETLKW`는 막는 잠금이 풀리거나 약해질 때까지 멈추고, 서로 기다리는 고리가 되면 `EDEADLK`다. 커널의 `fcntl`은 셋째 인자를 수로만 받으므로 `struct flock`은 확장 호출 `nuriteo_fcntl_lock`으로 값째 건넨다. WALI 호스트의 `fcntl`이 세 명령을 그리로 보낸다. 커널 시험(`crates/system-core/tests/locks.rs`) 일곱 가지와 프로브의 `lock`(부모의 잠금을 자식이 보는 것, 기다리다 받는 것, 종료와 `close`로 풀리는 것)이 확인한다.

WALI 저장소의 미리 빌드된 sqlite3 3.45.0(`examples/precompiled/sqlite/sqlite3.wasm`)도 손으로 돌려 봤다. 기본 VFS(잠금을 쓴다)로 파일 DB를 만들고, 따로 띄운 실행에서 고치고 읽고 `integrity_check`가 `ok`다. WAL 모드는 `locking_mode=EXCLUSIVE`일 때만 된다. 그때는 sqlite가 WAL 색인을 자기 메모리에 두고, 그렇게 만든 DB를 따로 띄운 실행들이 고치고 읽고 검사한다. 기본 잠금 모드의 WAL은 `disk I/O error`다. 색인 파일(`-shm`)을 쓰기 가능한 공유 `mmap`으로 여는데 호스트가 그것을 `ENODEV`로 거절하기 때문이다. 프로세스마다 메모리가 따로라 한쪽의 쓰기가 다른 쪽에 바로 보이게 할 수 없고, 되는 척하면 sqlite가 DB를 망가뜨릴 수 있어 거절로 둔다. 저장소의 시험에는 넣지 않았다.

**컴파일러.** clang 23이 `wasm32-unknown-linux-muslwali`를 안다. wasi-sdk 34가 그 clang과 wasm-ld를 담고 있어 LLVM 배포판(1.5 GB)을 받을 필요가 없다. rustc의 대상 이름 `wasm32-wali-linux-musl`을 clang에 주면 `long`이 32비트로 컴파일된다. clang의 드라이버가 찾는 `crt1.o`와 builtins의 자리가 이 sysroot, 이 SDK와 달라서 `-nostdlib`으로 직접 건다. builtins는 wasi-sdk의 스레드판을 쓴다. WALI 저장소가 쓰는 것도 wasi-sdk의 builtins다.

**확인하지 않은 것.**

- `siginfo_t`는 `si_signo`와 `si_pid`만 libc의 헤더로 확인했다. `SIGCHLD`의 `si_status` 같은 나머지 칸은 보지 않았다.
- 시험이 어느 호출을 부르는지 세지 않았다. libc 없는 프로브가 직접 부르는 것이 65개이고, libc 프로브가 소켓 14개와 `truncate`를 더 지난다. `chown` 계열, `tkill`, `tgkill`, `setsid`, `setpgid`, `rt_sigsuspend`, `clock_nanosleep`, `sched_getaffinity`, `accept4`는 어느 시험도 부르지 않는다.
- 시작 비용과 시스템 콜 하나의 비용. 구조체를 한 번 풀었다가 다시 짜므로 Node 계층보다 느릴 수 있다.
- Rust의 `tokio` 같은 비동기 런타임. `epoll`이 없어 되지 않을 것으로 본다. 돌려 보지 않았다.
- C++. libc++를 이 sysroot로 빌드하지 않았다.

**알려진 제약.**

- **남이 빌드한 WALI 프로그램은 파이프로 출력을 잃을 수 있다.** 고치지 않은 wali-musl의 시작 코드 때문이다(위의 패치). 미리 빌드된 sqlite3에서 확인했다. 엔진은 libc의 버퍼에 손댈 수 없다.
- **`epoll`, `select`, `sendmsg`, `recvmsg`가 없다.** `ENOSYS`다. 여러 디스크립터를 기다리는 길은 `poll`뿐이다.
- **시그널 처리기는 설치한 스레드에서만 돈다.** 처리기 표가 스레드의 호스트마다 따로다. 다른 스레드가 그 시그널을 받으면 어떻게 되는지는 확인하지 않았다.
- **남이 빌드한 WALI 프로그램의 `longjmp`는 프로세스를 끝낸다.** 그쪽은 `setjmp`를 가져오기로 부르고, 호스트는 0을 돌려줄 수 있을 뿐이다. wasm 예외를 쓰므로 이 sysroot로 빌드한 프로그램은 예외를 지원하는 엔진이 필요하다.
- **`fork`는 `vfork`다.** 자식은 `exec`나 `_exit`까지 부모의 메모리에서 돌고, 그동안 부모는 멈춰 있다. 자식이 쓴 변수는 부모에 남는다. `fork`를 부른 함수가 `exec` 전에 돌아가면 돌아올 프레임이 없어 프로세스가 끝난다. 함수 포인터로 부른 `fork`와 자식 안의 `fork`는 실패한다. `exec` 없이 일을 계속하는 자식(데몬, 작업자 프로세스)은 되지 않는다.
- **자식이 `exec` 전에 한 일 중 모아 두는 것은 정해져 있다.** `close`, `dup2`, `dup3`, `chdir`, `fchdir`, `setsid`, `setpgid`, 시그널 마스크, 기본값으로 되돌린 시그널이다. 그 밖의 호출은 부모의 것으로 바로 실행된다. 자식이 연 파일은 부모에도 남고, 자식이 `dup2`로 바꾼 번호에 `exec` 전에 쓰면 부모의 원래 파일로 간다. 자식의 `getpid`는 부모의 pid다.
- **가변 인자의 `int`.** wali-musl의 `fcntl`과 `ioctl`은 셋째 인자를 64비트 `long`으로 읽는데, 프로그램이 `int`를 넘기면 위쪽 절반은 스택에 있던 값이다. 호스트는 수로 담을 수 없는 64비트 인자를 그런 것으로 보고 아래 32비트만 쓴다. git의 `fcntl(fd, F_SETFD, flags)`가 이것이었다.
- **`fork` 없는 `execve`는 `ENOSYS`다.**
- **남이 빌드한 WALI 프로그램은 자식을 만들 수 없다.** 고치지 않은 wali-musl의 `posix_spawn`은 `clone`을 부른다.
- **쓰기 가능한 공유 파일 매핑은 `ENODEV`다.** 읽기 전용 공유 매핑은 매핑할 때의 복사본이다.
- **함수 표를 내보내지 않은 모듈은 처리기를 부를 수 없다.** `-Wl,--export-table`로 링크해야 한다. 없으면 그 시그널이 왔을 때 이유를 쓰고 기본 동작으로 끝난다. WALI 저장소의 미리 빌드된 프로그램이 그렇다.
- **`nanosleep`이 시그널로 끊겨도 남은 시간을 쓰지 않는다.** 커널 호출이 남은 시간을 돌려주지 않는다.
- **`sigaltstack`은 받고 무시한다.** 처리기는 프로그램의 스택에서 보통 호출로 돈다.

## 6. 4단계의 현재 상태

git 2.47.1이 커널 위에서 돈다. `tests/fixtures/wali-git/build.ts`가 git과 zlib 1.3.1의 릴리스 압축 파일을 SHA-256으로 고정해 받고(git의 값은 kernel.org의 `sha256sums.asc`와 같다) 5절의 툴체인으로 빌드한다(`pnpm build:wali-git`, 10초쯤, 3.7 MB). git의 소스는 고치지 않는다. 빌드 설정으로 뺀 것은 curl, OpenSSL, expat(원격 도우미), gettext, iconv, perl, `mmap`(파일을 읽는 쪽을 쓴다), libc의 정규식(`REG_STARTEND`가 없다), `daemonize`다. `daemonize`는 `exec` 없이 계속 도는 자식을 만들기 때문에 뺐고, 그러면 자동 유지 보수가 앞에서 돈다.

**시험.** `packages/process-runtime/test/wali-git.test.ts`가 같은 명령 60개를 커널의 git과 호스트의 git에 각각 실행하고 출력과 종료 코드를 모두 비교한다(`pnpm test:wali-git`). 날짜와 작성자를 고정하므로 객체 id가 같아야 한다. `init`, `add`, `status`, `commit`, `log`, `cat-file`, `diff`, 브랜치와 `checkout`, 병합, 주석 태그, `show-ref`, `ls-files`, `blame`, `grep`, `rebase`, 충돌이 난 병합과 그 해결, 로컬 `clone`, `file://` clone, 맨 저장소로의 `push`, `pull`, `fetch`, `gc`, `fsck`다. 자식 프로세스는 3단계의 `fork`와 `exec` 흉내로 만들고, 팩을 주고받는 쪽의 보조 절차(sideband)는 스레드에서 돈다. 로컬에서는 호스트의 git이 2.54이고 CI는 러너에 깔린 판이다. 판이 달라도 같아야 하는 출력만 골랐다.

**되지 않는 것.**

- 스레드 없이 빌드한 git은 `push`가 멈추고 `file://` clone이 트랩으로 끝났다. 그 git은 보조 절차를 `fork`한 자식에서 돌리고 그 자식이 `exit`로 끝나는데, 여기서는 자식이 부모와 같은 메모리를 쓰므로 부모의 `exit` 처리기 목록을 자식이 먼저 돌려 버린다. 그래서 스레드로 빌드한다.
- 원격 저장소(`https`, `ssh`)는 빌드에서 뺐다.
- git은 `/usr/bin`이 아니라 시험이 홈 디렉터리에 놓은 파일로 돈다. 셸 사용자는 `/usr/bin`에 쓸 수 없고, 프로그램을 시스템에 설치하는 경로가 아직 없다. `git-upload-pack` 같은 이름은 시험이 심볼릭 링크로 만든다.
- Chrome에서는 한 줄기만 확인한다(`tests/system/browser/processes.test.ts`): 커밋, `file://` clone, 맨 저장소로 `push`, `pull`, `fsck`. 호스트와의 60단계 대조는 Node의 커널 하네스에서 한다.
- 속도는 재지 않았다. 명령 하나가 30~80 ms쯤 걸렸고, 대부분은 3.7 MB 모듈의 컴파일일 것으로 본다. 컴파일된 모듈의 캐시가 없다.

