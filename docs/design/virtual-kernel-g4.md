# G4 계획: 고치지 않은 Linux 바이너리를 커널 위에서 돌리기

가상 커널([설계](virtual-kernel.md))의 G4 단계, 곧 다시 빌드하지 않은 Linux ELF 바이너리를 CPU 번역기로 돌리는 일의 계획과 진행 상태를 적는다. 끝난 단계는 설계 문서로 옮기고 여기서 지운다.

## 1. 범위

G4도 G3처럼 실행기를 하나 더 붙이는 일이다. 커널은 실행 파일의 앞머리가 ELF 매직이면 이미지를 ELF로 표시한다(`crates/system-core/src/syscall/spawn.rs`). 실행기는 그 파일을 읽어 CPU 에뮬레이터의 메모리에 올리고, 명령을 해석하다가 시스템 콜이 나오면 커널에 넘긴다. 프로세스마다 워커 하나, 동기 시스템 콜 채널이라는 전송 구조는 그대로다.

G3와 다른 점은 프로그램을 고르지 않는다는 것이다. 배포판이 빌드한 바이너리가 그대로 돈다. 대가는 속도다. 명령 하나하나를 해석한다.

하지 않는 것: x86-64와 aarch64 바이너리(2절), JIT, 페이지 보호(6절).

## 2. CPU는 riscv64다

번역할 CPU로 riscv64(RV64GC)를 골랐다.

| 기준 | riscv64 | x86-64 | aarch64 |
|---|---|---|---|
| 해석기 크기 | 명령 형식이 여섯 가지이고 플래그 레지스터가 없다. 해석기가 Rust 1,200줄쯤이다 | 가변 길이 명령과 접두사, 플래그, SSE와 AVX | 고정 길이이나 명령 종류가 많고 NEON이 사실상 필수다 |
| 커널 ABI와의 거리 | 커널과 같은 일반(generic) 시스템 콜 표와 LP64 구조체를 쓴다. 대부분의 호출이 인자 그대로 넘어간다 | 번호와 `struct stat`, 옛 호출(`open`, `stat`, `pipe`)이 다르다 | 커널의 ABI 그 자체다 |
| 바이너리 | Alpine, Debian, Ubuntu, Fedora에 riscv64 포트가 있다 | 가장 많다 | 많다 |

커널의 ABI가 aarch64이므로 aarch64가 가장 가깝지만 해석기가 크다. riscv64는 ABI가 거의 같으면서 해석기가 작다. 실행기가 맞추는 차이는 셋이다.

| riscv64의 정의 | 실행기가 하는 일 |
|---|---|
| `O_DIRECTORY`와 `O_DIRECT`, `O_NOFOLLOW`와 `O_LARGEFILE`의 값이 aarch64와 서로 바뀌어 있다 | `openat`, `fcntl`, `pipe2`, `dup3` 등에서 바꾼다 |
| `struct sigaction`에 `sa_restorer`가 없다(24바이트. 커널은 32바이트) | 다시 짠다 |
| `uname`의 machine | `riscv64`로 고쳐 돌려준다. 커널의 값은 `wasm32`다 |

x86-64 바이너리가 필요해지면 번역기를 하나 더 만들어야 한다. 그때는 시스템 콜 번호와 구조체 변환이 WALI 실행기(`packages/process-runtime/src/wali/host.ts`)에 이미 있다.

## 3. 구조

```
ELF 파일 ─ 커널: 형식 판정, 이미지(kind: elf) ─ 실행기 워커
                                                  ├ elf/image.ts    ELF를 읽어 메모리에 올린다
                                                  ├ elf/space.ts    주소 공간: brk, mmap, munmap
                                                  ├ elf/machine.ts  에뮬레이터 wasm 인스턴스
                                                  │    └ crates/rv64-emu  RV64GC 해석기
                                                  ├ elf/host.ts     ecall → 커널 시스템 콜, 스레드, futex
                                                  └ elf/fork.ts     fork: 메모리를 자식에게 보낸다
```

- **해석기(`crates/rv64-emu`).** RV64IMAFDC와 Zicsr를 해석한다. `wasm32-unknown-unknown`으로 빌드하면 33KB쯤이고, 내보내는 함수는 셋이다(`rv_init`, `rv_cpu`, `rv_run`). 게스트 메모리는 에뮬레이터가 가져오는 wasm 선형 메모리 안의 한 구간이고, 게스트 주소에 밑(base)을 더해 접근한다. 주소 0부터 4KB는 비워 두어 널 포인터가 폴트가 된다. 압축 명령(C)은 65,536칸 표로 미리 펴 둔다. `rv_run(budget)`은 `ecall`, `ebreak`, 잘못된 명령, 메모리 폴트, 예산 소진 중 하나로 돌아온다.
- **기계(`elf/machine.ts`).** 에뮬레이터 모듈은 호스트가 한 번 컴파일해 모든 실행기에 `shared.rv64`로 나눠 준다(`packages/browser-host/src/kernel/cpu-emulator.ts`). 이 모듈이 없는 호스트는 ELF 이미지를 `ENOEXEC`로 거부한다(`packages/browser-host/src/kernel/worker-runner.ts`). 메모리는 프로세스마다 하나인 공유 `WebAssembly.Memory`다.
- **주소 공간(`elf-runner.ts`, `elf/space.ts`).** 1GiB다. 맨 위에 스택 8MiB, 프로그램 뒤에 `brk` 구간 256MiB, 그 뒤가 `mmap` 구간이다. `mmap`, `munmap`, `mremap`, `brk`는 커널에 가지 않고 실행기가 한다. 파일 매핑은 읽어서 복사한다. 쓰기 가능한 공유 파일 매핑은 `ENODEV`다.
- **로더(`elf/image.ts`).** ELF64 리틀 엔디언, `EM_RISCV`, `ET_EXEC`와 `ET_DYN`(PIE)을 받는다. `PT_INTERP`가 있으면 그 파일(동적 링커)도 올리고 거기서 시작한다. 공유 라이브러리를 찾아 올리는 일은 동적 링커가 `openat`과 `mmap`으로 스스로 한다. 스택에는 `argv`, `envp`, 보조 벡터(`AT_PHDR`, `AT_BASE`, `AT_ENTRY`, `AT_RANDOM`, `AT_HWCAP` 등)를 Linux와 같은 모양으로 놓는다.
- **시스템 콜(`elf/host.ts`).** `ecall`이 나오면 `a7`의 번호로 표를 찾는다. 표의 항목 대부분은 인자의 종류(정수, 경로, 입력 버퍼, 출력 버퍼, `iovec`)만 적은 한 줄이고, 실행기가 게스트 메모리에서 꺼내 커널 프레임으로 옮긴다. 없는 번호는 `ENOSYS`다.

## 4. 프로세스: fork와 exec

G3는 `fork`를 `vfork` 식으로 흉내 냈다. 고치지 않은 바이너리는 진짜 `fork`를 부르고, 셸은 자식이 `exec` 없이 계속 돈다. 에뮬레이터는 프로세스의 상태 전부(레지스터와 메모리)를 값으로 쥐고 있으므로 복사할 수 있다. 커널에 호출 둘을 더했다.

- **`nuriteo_fork(token)`.** 부르는 프로세스를 복사한 자식을 만든다. 열린 파일, 작업 디렉터리, 시그널 처리기와 마스크를 물려받는다. 호스트는 같은 이미지에 `resume: token`을 붙여 자식의 실행기를 띄운다. 부모 실행기는 미리 파이프를 만들어 두 끝의 번호를 토큰에 담고, 레지스터와 매핑된 메모리(0이 아닌 페이지만)를 파이프에 쓴다. 자식 실행기는 프로그램을 올리는 대신 파이프에서 읽어 이어 간다. 메모리를 통째로 보내므로 `fork`의 값은 프로세스 크기에 비례한다. 쓸 때 복사(copy-on-write)는 없다.
- **`nuriteo_exec(dirfd, path, block)`.** pid를 지킨 채 이미지를 바꾼다. 커널이 새 이미지를 정하고, 다른 스레드를 끝내고, `O_CLOEXEC` 파일을 닫고, 잡던 시그널을 기본으로 돌린 뒤 호스트에 실행기를 멈추고 새로 띄우게 한다. 성공하면 응답이 없다. 알 수 없는 형식은 `ENOEXEC`이고, 내장 프로그램 자리 표시 파일은 내장 프로그램으로 실행한다. 그래서 에뮬레이터 안의 셸이 `/bin/ls` 같은 내장 프로그램과 wasm 프로그램을 띄울 수 있다. 호스트가 새 실행기를 띄우지 못하면 프로세스는 126으로 끝난다.

**시그널.** 처리기의 주소를 커널에 토큰으로 넘긴다. 시스템 콜 경계에서 `nuriteo_sigtake`로 꺼낸 시그널은 게스트 스택에 riscv64의 `rt_sigframe`(`siginfo`와 `ucontext`)을 쌓고 처리기로 뛴다. 돌아올 주소는 `rt_sigreturn`을 부르는 두 명령짜리 페이지다. `SA_RESTART`인 호출은 처리기 뒤에 `ecall`을 다시 실행한다. `sigaltstack`, `siglongjmp`가 된다.

## 5. 스레드

게스트 스레드 하나는 하트(hart) 하나이고, 하트 하나는 같은 메모리 위에 올린 에뮬레이터 인스턴스 하나다. 워커도 커널 태스크도 스레드마다 하나다. WALI 실행기의 스레드와 같은 배선을 쓴다(`RUNNER_THREAD`).

- **`clone(CLONE_THREAD)`.** 부모 실행기가 주소 공간에서 한 덩이(196KB)를 떼어 그 하트의 레지스터와 에뮬레이터 스택을 둔다. 레지스터는 부모의 것을 복사하고 `a0`은 0, `sp`와 `tp`는 `clone`이 준 값으로 놓는다. 새 워커는 스레드용 모듈을 같은 메모리에 올리고, 내보낸 `__stack_pointer`를 제 스택으로 옮긴 뒤 `rv_run`을 돈다. 부모는 자식이 태스크 번호를 알릴 때까지 기다린다.
- **원자 명령.** `lr`/`sc`와 `amo*`는 호스트의 원자 연산이다. `sc`는 `lr`이 읽은 값이 그대로일 때만 성공한다(값 비교이므로 ABA는 통과한다. QEMU의 사용자 모드와 같다).
- **futex.** 게스트 메모리의 워드를 `Atomics.wait`과 `Atomics.notify`로 기다리고 깨운다. 커널을 거치지 않는다. 기다리는 동안 50ms마다 시그널이 왔는지 보고, 왔으면 `EINTR`로 돌아가 처리기를 먼저 돌린다. `FUTEX_REQUEUE`는 옮기는 대신 깨운다.
- **끝.** 스레드의 `exit`는 `CLONE_CHILD_CLEARTID` 주소에 0을 쓰고 깨운 뒤 덩이를 돌려주고 태스크를 끝낸다. 첫 스레드가 다른 스레드보다 먼저 `exit`하면 시그널을 모두 막고 프로세스가 끝날 때까지 잔다. 프로세스는 첫 스레드와 함께 끝나기 때문이다.
- **주소 공간.** 어느 페이지가 매핑됐는지는 스레드마다 다른 워커가 고치므로 공유 버퍼에 두고 잠금을 잡는다(`elf/space.ts`).

**stable 툴체인으로 빌드한다.** Rust의 stable은 공유 메모리용 wasm을 링크하지 못한다. 표준 라이브러리가 원자 명령 없이 빌드되어 있어 링커가 `--shared-memory`를 거부한다. WALI의 Rust처럼 nightly와 `-Zbuild-std`를 쓰면 되지만, 에뮬레이터는 제품 이미지에 들어가므로 툴체인을 늘리지 않았다. 대신 이렇게 한다.

| 필요한 것 | 방법 |
|---|---|
| 게스트의 원자 명령이 진짜 원자 연산일 것 | 이 크레이트만 `-Ctarget-feature=+atomics`로 빌드한다(`crates/rv64-emu/.cargo/config.toml`). 원자 명령은 공유가 아닌 메모리에서도 유효하다 |
| 메모리가 공유일 것 | 링크는 `--import-memory`로 하고, 호스트가 컴파일하기 전에 가져오기의 한계 플래그 한 바이트를 공유로 고친다(`cpu-emulator.ts`) |
| 스레드의 인스턴스가 데이터를 다시 쓰지 않을 것 | 스레드용 모듈은 데이터 구역을 뺀 사본이다. 첫 인스턴스가 이미 썼고 그 뒤로 고친 값이 있다 |
| 인스턴스마다 스택이 따로일 것 | `__stack_pointer`를 내보내고 호스트가 옮긴다 |

에뮬레이터의 코드는 스레드에서 할당하지 않고 스레드 지역 저장소를 쓰지 않는다. 표준 라이브러리 안의 원자 연산은 여전히 원자적이지 않지만, 스레드가 함께 쓰는 표준 라이브러리 상태가 없다. rustc는 `-Ctarget-feature=+atomics`가 안정 기능이 아니라고 경고한다. 막히면 원자 명령을 호스트의 `Atomics` 가져오기로 바꾸면 된다.

## 6. 단계

| 단계 | 목표 | 완료 조건 | 상태 |
|---|---|---|---|
| 1 | 정적 바이너리 | 배포판의 정적 busybox가 셸 스크립트(`fork`, `exec`, 파이프, 시그널)를 돌린다 | 끝났다 |
| 2 | 동적 링킹 | 배포판의 동적 링커가 공유 libc를 올려 프로그램을 돌린다 | 끝났다. 배포판 루트 파일 시스템 전체는 아직이다 |
| 3 | 스레드 | `pthread` 프로그램이 돈다 | 끝났다(5절) |
| 4 | 제품 연결 | Studio 터미널에서 riscv64 바이너리를 실행한다 | 끝났다. 바이너리를 받는 경로는 아직이다 |

### 확인한 것

`pnpm test:elf`(Node), `pnpm test:processes-chrome`(Chrome), `pnpm test:kernel-terminal-chrome`(Studio 터미널)이 본다. 픽스처는 `pnpm build:elf-fixtures`가 만든다.

- **호스트 대조.** `tests/fixtures/wali-libc/probe.c`를 riscv64 Linux용으로 정적 링크해 돌린 결과가 같은 소스를 이 기계의 컴파일러로 빌드해 돌린 결과와 같다. 22개 사례다: 인자와 환경, stdio, 파일, 80MB `malloc`, 시그널 처리기와 `siginfo`, 파이프와 `poll`, 유닉스와 TCP 소켓, `posix_spawn`, `system`과 `popen`, `setjmp`, `fork`와 `exec`, `vfork`, 레코드 잠금, 스레드(뮤텍스 경합, 스레드 지역 저장소, 조건 변수, 막히는 입출력), 시간, `printf`와 libm, 종료 코드, `abort`.
- **스레드가 있는 프로세스의 끝과 `fork`.** `tests/fixtures/elf/threads.c`도 같은 방식으로 대조한다: 첫 스레드가 먼저 떠나는 경우, 다른 스레드가 `exit`하는 경우, 스레드가 둘인 프로세스의 `fork`, 스레드 48개의 생성과 합류.
- **동적 링킹.** 같은 프로그램을 공유 libc에 링크하고 Alpine의 `ld-musl-riscv64.so.1`로 올려 스레드를 포함한 다섯 사례가 같다.
- **남이 빌드한 바이너리.** Alpine 3.20의 `busybox-static` 패키지에서 꺼낸 `busybox.static`이 셸 스크립트를 돌린다: `find`, `grep`, `awk`, `trap`과 `kill`, 백그라운드 작업과 `wait`, 명령 치환, heredoc, `seq | md5sum`, `gzip | gunzip`, `tar`. 셸이 내장 프로그램(`/bin/uname`)도 띄운다.
- **해석기.** ISA가 결과를 정해 둔 가장자리(0으로 나누기, 범위를 넘는 변환, NaN 상자, `lr`/`sc`, 원자 연산, 폴트)와, 네 하트가 스레드 넷에서 한 워드에 `amoadd`를 20만 번 하는 것을 `crates/rv64-emu/tests/instructions.rs`가 본다.
- **제품.** 웹 앱의 커널 자산에 에뮬레이터가 들어간다(`rv64-emu.wasm`, `apps/web/tooling/build-kernel-runtime-assets.ts`). Studio 터미널에서 busybox가 셸과 파이프를 돌리고, 스레드 프로그램과 동적 링크된 프로그램이 돌고, `^C`가 에뮬레이터 안의 셸과 그 자식을 130으로 끝낸다(`apps/web/test/runtime/kernel-wasm-browser.test.ts`).

툴체인은 zig 0.16.0의 `cc`다(`tooling/elf/toolchain.ts`). musl과 riscv64 교차 컴파일을 한 바이너리에 담고 있어 sysroot를 따로 빌드하지 않는다. zig와 Alpine 패키지는 SHA-256을 고정해 받는다.

### 한계

- **스레드의 남은 것.** 스레드 생성은 워커 하나를 띄우는 값이다. `futex`의 우선순위 상속(`FUTEX_LOCK_PI`)과 견고한 뮤텍스 목록(`set_robust_list`)은 없다. 스레드가 여럿인 프로세스의 `fork`는 부른 스레드만 가진 자식을 만들지만, 다른 스레드의 하트 덩이가 자식에 매핑된 채 남는다.
- **페이지 보호가 없다.** `mprotect`는 아무 일도 하지 않는다. 읽기 전용 구역에 쓰거나 실행 불가 구역으로 뛰어도 폴트가 나지 않는다. 주소 공간 밖과 널 페이지만 `SIGSEGV`다. 스택 가드 페이지에 기대는 프로그램은 다르게 죽는다.
- **부동소수점.** 산술은 늘 가장 가까운 짝수로 반올림한다. `frm`의 다른 모드는 정수 변환에만 쓰인다. 예외 플래그(`fflags`)는 쌓이지 않는다. `fma`는 wasm에 없어 소프트웨어로 계산한다.
- **속도.** 해석기다. 네이티브로 빌드한 해석기가 개발 기계에서 470 MIPS쯤 나왔다. wasm에서의 수치와 브라우저에서의 수치는 재지 않았다. JIT(riscv64 블록을 wasm 함수로 번역)는 필요가 확인되면 한다.
- **`fork`가 비싸다.** 메모리를 파이프로 보낸다(4절).
- **주소 공간이 1GiB로 고정이다.**
- **`/proc/<pid>/maps`가 없다.** 주소 공간은 실행기 안에 있고 커널은 모른다.
- **바이너리를 받는 경로가 없다.** 제품은 프로젝트 파일로 들어온 riscv64 바이너리를 실행할 뿐이다. 배포판의 패키지를 받아 설치하는 길은 없다.

### 다음에 할 일

- 배포판의 루트 파일 시스템(Alpine minirootfs)을 올려 `apk`와 동적 링크된 도구를 돌려 본다. 동적 링커가 쓰는 경로(`/lib`)에 파일을 두려면 루트 권한이 필요하다. 시험은 지금 링커 경로를 `/tmp`로 고쳐 쓴다.
- wasm에서의 속도 측정과, 느린 곳이 명령 해석인지 시스템 콜 왕복인지의 구분.
- 어떤 바이너리를 어디서 받는지의 정책(중계 정책, 설계 문서 9.1절)과 그에 따른 설치 경로.
