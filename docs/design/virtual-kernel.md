# 가상 커널 설계

상태: 4차 초안. 작성일 2026-12-10. 독립 검토, 실험 일곱 개, 단계 1a, 1b 전송 계층, 2a의 구현 결과를 반영했다. 바뀐 곳은 19절부터 21절에 모았다.

이 문서는 NURITEO의 가상 OS 계층을 Linux 시스템 콜 모양의 Rust 가상 커널로 다시 세우는 설계다. 각 주장에는 근거의 종류를 붙였다. "확인"은 이 저장소의 코드를 읽어 확인한 것, "실측"은 실행해서 잰 것, "추론"과 "추측"은 검증하지 않은 판단이다.

## 1. 문제

NURITEO는 브라우저 안에서 개발 환경을 돌린다. 지금 구조에서는 실제 npm, Vite, Next가 돌지 않는다. 원인은 OS 상태의 주인이 없다는 것이다.

- 파일 저장소가 최소 다섯 군데다. `MemoryPackageManagerWorkspace`, 시스템 워커의 JS `Map`, `ShellRuntime.files`, `MemoryOpfs`, Rust `SystemFs`가 각자 파일을 가진다(확인).
- Rust 커널은 프로세스 워커마다 따로 뜨고 PTY를 만들 때마다 초기화된다. 공유되는 커널 상태가 없다(확인, `packages/workers/process-worker.ts:53-66`, `packages/browser-host/src/process/virtual-pty.ts:29-33`).
- 프로세스가 가짜다. `child_process`는 대상 스크립트에서 `console.log`를 정규식으로 찾아 결과를 흉내 낸다(확인, `packages/node-runtime/src/package-managers/cli-evaluator-run.ts:610-655`).
- 네트워크가 소켓이 아니다. `net.Socket.connect`는 실패하고 미리보기는 함수 호출로 끝난다(확인, `builtins/net.ts:25`, `packages/workspace-runtime/src/controller-files.ts:46`).
- 그래서 Vite와 Next는 훅을 호출하는 가짜 패키지로 대체돼 있다(확인, `frameworks/vite-workflow-install.ts:244-268`).

설계가 지켜야 하는 제약은 다음과 같다.

- JS는 브라우저의 JS 엔진에서 실행한다. unkernel 실측에서 에뮬레이션된 JS는 네이티브보다 10~70배 느렸다(실측, 이전 벤치마크).
- 라이선스는 Apache-2.0을 유지한다. Linux 코드를 가져오지 않는다.
- 나중에 다시 빌드한 네이티브 프로그램과 CPU 번역기를 같은 커널에 붙일 수 있어야 한다.
- 같은 커널이 브라우저(wasm)와 서버(네이티브)에서 돌아야 한다.
- 앱은 Chrome 전용이고 교차 출처 격리 헤더를 이미 쓴다(확인, `apps/web/next.config.ts:13-18`).

## 2. 목표와 범위

"Linux처럼 동작한다"를 통과 기준으로 정의한다. 커널의 시스템 콜은 이 기준이 요구하는 순서대로만 구현한다.

| 단계 | 통과 기준 |
|---|---|
| G1 | 실제 npm CLI와 실제 Vite가 수정 없이 동작한다 |
| G2 | 실제 Next dev와 build가 동작한다 |
| G3 | 다시 빌드한 C, Rust 프로그램(git 등)이 동작한다 |
| G4 | CPU 번역기를 통해 받은 Linux 바이너리가 동작한다 |

이 문서는 G1까지를 구체적으로 설계하고, G2~G4는 커널이 미리 남겨 둘 자리만 정한다.

G1에는 눈에 덜 띄는 요구가 들어 있다. Vite 8은 Rolldown을 쓰고, 이 저장소의 호환성 기록에 `@rolldown/binding-wasm32-wasi`가 나온다(확인, `compat/ecosystem-fixture-actual-product-results.json`). 그 바인딩은 `node:wasi`와 `worker_threads`를 쓴다(검토 에이전트의 보고, 패키지 이름으로 미루어 타당). 그래서 G1의 범위에 `worker_threads`와 WASI가 들어간다.

하지 않는 것은 다음과 같다. 네임스페이스와 cgroup, 커널 모듈, io_uring, 여러 사용자와 권한 상승, 장치 드라이버.

## 3. 사용하는 쪽에서 본 모습

타입 설계는 아래 세 사용처에서 거꾸로 끌어냈다.

### 3.1 프로세스 안의 Node 계층

프로세스 워커 안에서 Node 계층은 동기 시스템 콜을 부른다. 호출자는 전송 방식을 모른다.

```ts
import { sys } from "@nuriteo/syscall";

const fd = sys.openat(AT_FDCWD, "/workspace/package.json", O_RDONLY, 0);
const st = sys.fstat(fd);
const bytes = sys.read(fd, st.size);
sys.close(fd);
```

실패는 `SyscallError`로 던져지고 `errno`가 Linux 값이다. Node 계층은 이를 `ENOENT` 같은 Node 오류로 그대로 옮긴다.

### 3.2 메인 스레드의 에디터와 SDK

메인 스레드는 멈출 수 없으므로 같은 시스템 콜을 비동기로 부른다.

```ts
const kernel = await bootKernel({ storage: opfsStorage("project-1") });

await kernel.fs.writeFile("/workspace/src/App.tsx", text);
const proc = await kernel.spawn("npm", ["run", "dev"], { cwd: "/workspace", pty: term });
const status = await proc.wait();
for await (const ev of kernel.fs.watch("/workspace/src")) refreshTree(ev);
```

에디터, 터미널, dev 서버가 같은 커널의 같은 파일을 본다.

### 3.3 커널 안의 시스템 콜 처리기

처리기는 타입이 붙은 인자를 받고 결과를 돌려주는 함수다. 전송, 바이트 해석, 대기 재시도는 처리기 밖에서 끝난다.

```rust
fn sys_read(k: &mut Kernel, task: TaskId, a: ReadArgs) -> SysResult {
    let file = k.task(task).fds.get(a.fd)?;
    file.read(k, a.len)
}
```

`file.read`가 `Err(Errno::EAGAIN)` 대신 `Blocked(WaitKey)`를 돌려주면, 커널이 그 태스크를 대기열에 넣고 조건이 풀릴 때 같은 호출을 다시 실행한다.

## 4. 구조

### 4.1 전체 그림

```
메인 스레드            커널 워커                    프로세스 워커 (프로세스마다 하나)
에디터, 터미널 UI       system_wasm (Rust)           실행기 (JS, 나중에 wasm과 번역기)
SDK 비동기 클라이언트   채널 서버, 백엔드 구현         동기 시스템 콜 클라이언트
      |                  |        |                         |
      +--- 채널 --------+        +-------- 채널 ----------+
                         |
                   OPFS, 시계, 네트워크 중계 (주입되는 백엔드)
```

- **커널 워커는 하나다.** Rust 커널 인스턴스 하나가 모든 OS 상태를 가진다. 상태를 쓰는 곳이 하나라서 잠금이 없다.
- **프로세스는 워커 하나다.** 무한 루프가 탭을 멈추지 않고, 브라우저가 코어를 배분한다.
- **채널은 프로세스마다 하나다.** 커널은 채널로 호출자를 식별한다. 지금은 헤더의 pid를 그대로 믿는다(확인, `crates/system-wasm/src/dispatch.rs`). 새 설계에서는 프로세스가 pid를 속일 수 없다.

### 4.2 계층과 소유

| 계층 | 가진 것 | 모르는 것 |
|---|---|---|
| `system-core` (Rust) | 파일, 프로세스, 디스크립터, 파이프, 소켓, PTY, 시그널, 대기열 | 브라우저, 전송 방식, 워커 |
| `system-wasm` (Rust) | wasm 내보내기, 요청 바이트를 `Syscall`로 해석 | OS 규칙 |
| 커널 호스트 (TS, 커널 워커) | 채널 서버, 백엔드 구현(OPFS, 시계, 네트워크), 프로세스 워커 생성 | OS 규칙 |
| 실행기 (TS, 프로세스 워커) | 프로그램 실행, Node API를 시스템 콜로 번역 | 다른 프로세스의 상태 |
| SDK (TS, 메인 스레드) | 비동기 클라이언트, 편의 함수 | 커널 내부 |

OS 규칙은 `system-core` 한 곳에만 있다. 나머지 계층은 얇고 기계적이다.

## 5. 시스템 콜 ABI

### 5.1 번호, 구조체, 오류는 Linux aarch64를 따른다

- **번호.** Linux의 범용 시스템 콜 표(aarch64가 쓰는 표)를 쓴다. 예를 들면 `openat`, `read`, `write`, `close`, `epoll_pwait`이 그 표의 번호 그대로다. 나중에 aarch64 번역기가 시스템 콜을 변환 없이 넘길 수 있다.
- **구조체.** `stat`, `dirent64`, `termios`, `sockaddr`, `epoll_event`, `timespec`의 바이트 배치가 aarch64 Linux와 같다.
- **오류.** 반환값이 음수이면 `-errno`이고 값은 Linux와 같다. 지금도 오류 번호는 Linux 값이지만 대부분을 `EINVAL`로 뭉갠다(확인, `dispatch.rs:44-83`). 새 설계에서는 처리기가 `Errno`를 직접 돌려준다.
- **확장.** Linux에 없는 동작은 `0x8000` 이상의 번호에 둔다. 처음에는 `nuriteo_spawn` 하나뿐이다. 이유는 8.2절에 있다.

번호와 구조체 배치의 기준은 Linux 커널 헤더다. 구현은 `libc` 크레이트의 aarch64 Linux 정의와 하나씩 대조하는 테스트를 둔다(구현됨, `crates/system-conformance/tests/abi_matches_libc.rs`). libc와 커널이 다른 값은 커널을 따른다. `O_LARGEFILE`이 그런 예다(실측, 대조 테스트).

**플랫폼 정체성은 ABI와 따로 정한다.** 커널 ABI의 구조체 배치는 aarch64이고, Node가 보고하는 아키텍처는 `wasm32`다. P6 실험이 정했다(에이전트가 호스트 Node 24.17과 npm 11.13에서 실행).

| 값 | 보고할 것 | 근거 |
|---|---|---|
| `process.platform`, `os.platform()` | `linux` | Vite와 Rolldown이 동작. darwin이면 네이티브 `fsevents`가 끌려온다 |
| `process.arch`, `os.arch()` | `wasm32` | npm이 설정 없이 `@rolldown/binding-wasm32-wasi`를 설치 |
| libc 보고값 | 없음 | npm이 `-gnu`, `-musl` 네이티브 패키지를 전부 거부 |
| `uname`의 machine | `wasm32` | 시험하지 않은 추론. 번역기 단계에서 다시 본다 |
| `process.versions.webcontainer` | 제거 | 필요 없고, 있으면 Rolldown이 실행 중 `pnpm`으로 바인딩을 받으려 한다 |

지금의 `x64`는 가장 나쁜 값이다. libc 정보가 없어서 npm이 Rolldown 바인딩을 하나도 설치하지 않았다(실행 결과).

### 5.2 표 하나에서 전부 생성한다

지금 `packages/protocol/schema.json`과 `tooling/generators/generate-protocol.ts`가 TS와 Rust 상수를 함께 생성한다(확인). 이 장치를 확장한다. 시스템 콜 표 하나가 아래를 모두 만든다.

- Rust의 `Syscall` 열거형과 바이트 해석기
- TS의 `sys.*` 함수와 구조체 인코더, 디코더
- 구현 상태표(구현됨, `ENOSYS`, 계획 없음)
- 대조 테스트의 스크립트 형식

표는 번호와 이름만 담지 않는다. 인자마다 방향(입력, 출력, 양방향), 크기의 출처(다른 인자, 반환값, `ioctl` 요청 번호), 중첩 포인터(`iovec` 배열, `msghdr`, `argv`)를 기술한다. 5.3절의 "포인터는 오프셋" 규칙만으로는 중첩 구조를 옮길 수 없기 때문이다. 이 기술이 표에 있어야 JS 클라이언트, wasm libc, 번역기가 같은 정보에서 변환 코드를 생성한다.

새 시스템 콜을 추가하는 사람은 표에 한 줄을 넣고 처리기 함수 하나를 쓴다. 생성물이 표와 어긋나면 CI가 실패하게 한다. 지금은 그 검사가 없다(확인).

### 5.3 프레임

요청 하나는 고정 헤더와 인자 영역으로 이루어진다.

```
u32 magic   u16 abi(=2)   u16 flags
u32 nr      u32 tid
i64 args[6]
i64 ret                       // 응답에서 커널이 채움
u32 in_len  u32 out_len       // 인자 영역 뒤에 붙는 바이트 길이
... in 바이트 ... out 바이트 ...
```

Linux에서 포인터인 인자는 프레임 시작을 기준으로 한 바이트 오프셋이고, 0은 `NULL`이다. 데이터 영역 기준으로 하면 `NULL`을 표현할 수 없고 `utimensat`이 `NULL`을 쓴다(구현에서 발견). 출력이 여러 개인 호출(`wait4`, `recvmsg`)은 출력 인자마다 자기 오프셋과 크기를 갖는다(구현됨). 출력끼리 겹치면 `EFAULT`다. 해석이 디스크립터 조회보다 먼저 일어나므로, 디스크립터와 포인터가 둘 다 잘못된 호출은 Linux의 `EBADF` 대신 `EFAULT`나 `EINVAL`을 돌려준다. 받아들인 차이다. 실행기의 종류와 무관하게 같은 규칙을 쓴다. JS 실행기는 처음부터 채널에 쓰고, wasm 실행기와 번역기는 자기 메모리에서 채널로 복사한다.

지금의 JSON 페이로드(`data: [...bytes]`, 확인 `packages/node-runtime/src/bindings/fs.ts:30-36`)는 없앤다.

데이터 영역은 채널마다 기본 1 MiB다. 더 큰 읽기와 쓰기는 Linux처럼 짧은 결과를 돌려주고 호출자가 반복한다.

### 5.4 경계에서 한 번 해석한다

```rust
pub enum Syscall {
    Openat(OpenatArgs),
    Read(ReadArgs),
    Write(WriteArgs),
    // 표에서 생성
}

pub struct OpenatArgs { pub dirfd: DirFd, pub path: PathArg, pub flags: OpenFlags, pub mode: Mode }
pub struct Fd(u32);
pub enum DirFd { Cwd, Fd(Fd) }
pub struct OpenFlags(u32);     // 알 수 없는 비트의 처리는 Linux의 해당 호출을 따른다
```

해석기는 `system-core`의 `abi` 모듈에 있는 순수 함수이고 표에서 생성된다. `system-wasm`과 대조 테스트가 같은 함수를 쓴다. 해석에 실패하면 처리기를 부르지 않고 `EINVAL`이나 `EFAULT`를 돌려준다. 어떤 입력이 실패인지는 Linux가 기준이다. `openat`은 알 수 없는 플래그 비트를 무시하므로 해석기도 무시한다. 1차 구현은 이를 `EINVAL`로 거부하는데, 초안의 잘못된 지시를 따른 것이라 고친다. `system-core` 안에서는 타입을 믿고 다시 검사하지 않는다.

## 6. 커널 내부 모델

### 6.1 태스크와 프로세스

```rust
pub struct Kernel {
    tasks: Tasks,
    vfs: Vfs,
    net: Net,
    waits: WaitQueues,
    timers: Timers,
    host: Box<dyn Host>,
}

pub struct Process {
    pid: Pid, parent: Pid, pgid: Pgid, sid: Sid,
    cwd: DirRef, umask: Mode,
    fds: FdTable,
    signals: SignalState,
    children: BTreeSet<Pid>,
    state: ProcessState,
}

pub enum ProcessState {
    Running,
    Zombie { status: WaitStatus },   // 부모가 wait로 거둘 때까지 남는다
}
```

지금 프로세스 표는 종료된 항목을 영원히 두고 `wait`, 자식 목록, `SIGCHLD`가 없다(확인, `process/table.rs:322-340`). 새 모델은 Linux의 생명주기를 따른다. 종료하면 좀비가 되고, 부모가 `wait4`로 거두면 사라지고, 부모가 먼저 죽으면 pid 1이 물려받는다.

시그널은 Linux 번호 전체를 쓴다. 지금은 네 가지뿐이다(확인, `process/state.rs:38-47`). 시그널 전달은 8.4절에서 다룬다.

### 6.2 디스크립터는 한 겹이다

```rust
pub struct FdTable { slots: Vec<Option<FdEntry>> }      // 가장 낮은 빈 번호를 재사용
pub struct FdEntry { file: FileRef, cloexec: bool }
pub struct FileRef(Rc<OpenFile>);                       // dup과 상속이 같은 열린 파일을 공유

pub struct OpenFile { flags: Cell<OpenFlags>, offset: Cell<u64>, kind: FileKind }

pub enum FileKind {
    Regular(InodeRef),
    Directory(InodeRef),
    PipeRead(PipeRef), PipeWrite(PipeRef),
    PtyMaster(PtyRef), PtySlave(PtyRef),
    Socket(SocketRef),
    Epoll(EpollRef),
    EventFd(EventFdRef),
    Inotify(InotifyRef),
}
```

지금은 `SystemFs`와 `KernelIo`가 각자 디스크립터 표를 가져 어긋날 수 있고, 파이프와 소켓은 표에 들어가지 않는다(확인). 새 모델에서는 프로세스당 표가 하나이고 모든 종류가 `FileKind` 하나로 들어온다. `read`, `write`, `poll`, `ioctl`, `close`는 `FileKind`에 대한 한 번의 분기다.

`FileKind`를 트레이트 객체가 아니라 열거형으로 둔 이유는 두 가지다. 스냅샷이 모든 종류를 알아야 하고, 종류가 커널 안에서 닫힌 집합이기 때문이다.

### 6.3 파일 시스템

```rust
pub struct Vfs { mounts: MountTable, inodes: InodeTable, watches: Watches }

pub struct Inode {
    kind: InodeKind,                 // File, Dir, Symlink, CharDev, Fifo, Socket
    mode: Mode, uid: u32, gid: u32,
    nlink: u32,
    atime: Timespec, mtime: Timespec, ctime: Timespec,
    open_count: u32,                 // nlink와 함께 0이 되면 해제
}
```

Linux 의미를 처음부터 넣는다. 지금 코드에 없는 것은 상대 경로와 `..`, `O_APPEND`와 `O_EXCL` 같은 플래그, `lseek`, `getdents64`, `rmdir`, 권한 비트와 시간이다(확인). 읽어서 찾은 결함(`rename`의 비원자성, 심볼릭 링크 순환 한도 없음, 비어 있지 않은 디렉터리 삭제)은 재작성 범위 안에서 사라진다.

경로 해석은 한 함수가 맡는다. `dirfd`, 현재 디렉터리, 심볼릭 링크 한도(40회, 넘으면 `ELOOP`), 마운트 경계를 그 함수가 처리한다.

마운트는 네 종류로 시작한다.

| 마운트 | 내용 | 저장 |
|---|---|---|
| `/` | 프로젝트와 `node_modules` | 저장소 백엔드 |
| `/tmp` | 임시 파일 | 메모리 |
| `/dev` | `null`, `zero`, `urandom`, `tty`, `ptmx`, `pts/*` | 없음 |
| `/proc` | `self`, `<pid>/cmdline` 등 도구가 읽는 최소 집합 | 없음 |

파일 감시는 inotify 디스크립터로 제공한다. 지금의 감시는 같은 객체를 통한 쓰기만 알린다(확인, `cli-fs.ts:643-670`). 커널이 모든 쓰기를 보므로 에디터가 고친 파일을 dev 서버가 알게 된다. Vite의 HMR이 여기에 의존한다.

### 6.4 저장소 백엔드

커널이 마운트하는 파일 시스템은 `system_storage::FileStore` 트레이트 하나다(구현, `crates/system-storage/src/fs.rs`). `/`는 `Store`(팩, 저널, 메모리 색인)이고 `/tmp`와 `/dev`는 `MemStore`다. 커널 안의 inode 표와 `Vec<u8>` 파일 노드는 없앴고, 시스템 콜은 백엔드를 묻지 않는다. 경로 해석, 권한과 스티키 검사, `blocks`, `blksize`, `dev` 계산, inotify 전달은 커널에 남는다.

백엔드는 동기다. 브라우저의 전용 워커에서는 OPFS 동기 접근 핸들을 쓸 수 있으므로 커널 워커가 동기로 읽고 쓴다(제 지식, 구현 전 P2 실험으로 확인).

배치는 로그 구조로 한다. 파일 내용은 큰 팩 파일 몇 개에 이어 쓰고, inode 표와 디렉터리는 메모리에 두며 변경을 저널에 기록한다. `npm install`은 작은 파일 수만 개를 쓰는데, 이를 OPFS 파일 수만 개가 아니라 순차 쓰기로 바꾸기 위해서다(추론).

구현은 세 가지를 둔다. 메모리 백엔드(테스트와 임시 세션), OPFS 백엔드(브라우저), 디렉터리 백엔드(네이티브 서버).

P2 실험이 이 배치를 지지한다(에이전트가 Chrome 158에서 실행, 파일 2만 개, 읽은 바이트 전부 체크섬 일치).

| 작업 | 팩 하나에 이어 쓰기 | 파일마다 OPFS 파일 |
|---|---|---|
| 2만 개 쓰기 (실제 패키지 저장소의 크기 분포, 355 MB) | 0.19초 | 6.3~9.7초 |
| 전부 읽기 | 0.05초 | 4.3~8.2초 |
| 무작위 읽기 1만 회 | 0.02초 | 2.3~4.2초 |

파일마다 두는 방식은 파일당 핸들 열기 0.3~0.5 ms가 한계였다. 1초 간격 `flush`의 비용은 거의 없었다.

이 배치가 요구하는 규칙이 네 가지 있다.

- **커밋 시점.** 저널은 `fsync`, 프로세스 종료, 그리고 정해진 간격(기본 1초)에 커밋한다. 커밋 사이에 커널이 죽으면 그 구간의 변경을 잃는다. 저널 항목은 순서대로 적용하면 같은 상태가 되도록 만든다. `rename`은 항목 하나다.
- **압축.** 지워지거나 덮어쓴 내용이 팩에 남는다. 죽은 공간이 정한 비율을 넘으면 살아 있는 구간을 새 팩으로 옮긴다. 스냅샷이 가리키는 구간은 옮기거나 지우지 않는다.
- **탭 하나가 프로젝트 하나를 연다.** OPFS 동기 접근 핸들은 기본이 배타 잠금이고, 첫 탭이 잡고 있으면 두 번째 탭은 어떤 모드로도 열지 못했다(P2 실측). 프로젝트마다 Web Lock을 잡는다. 두 번째 탭은 팩을 열지 않고 안내만 보여 준다. 읽기가 필요하면 `getFile()` 스냅샷으로 읽는다.
- **복구는 저널을 믿는다.** 워커 종료, 렌더러 충돌, 브라우저 강제 종료 시험에서 `flush`하지 않은 팩 바이트도 남아 있었지만 저널에는 `flush`한 항목만 있었다(P2 실측). 저널의 마지막 항목 뒤에 있는 팩 바이트는 버린다. macOS에서 `flush`는 전원 손실에 대한 보장이 아닌 것으로 보인다(추론). 지금도 작성자 임대에 Web Lock을 쓴다(확인, `apps/web/src/runtime/local-draft-writer.ts:51-59`).
- **큰 입출력은 나눈다.** 커널 워커가 하나이므로 큰 읽기나 커밋 동안 모든 프로세스가 멈춘다. 한 번의 저장소 호출이 다루는 크기에 상한을 둔다.

#### 커널에 연결한 결정 (구현)

- **inode 번호.** `InodeId`는 (마운트, 저장소의 inode 번호)다. `st_ino`가 저장소 번호이므로 재부팅 뒤에도 같다(Node와 Chrome 테스트에서 확인). 전역 번호를 저장소 번호로 바꾸는 표는 두지 않았다.
- **커널만 아는 상태.** 열린 파일과 작업 디렉터리는 `retain`/`release`로 저장소가 센다. 지운 뒤에도 열려 있는 디렉터리는 `..`로 부모를 붙잡는다. 감시 이벤트가 하드 링크의 이름을 찾도록 저장소가 비디렉터리의 부모를 메모리에만 기록한다(`FileStore::links`). 마지막 이름을 잃고 열려 있는 inode의 마지막 이름만 커널이 기억한다.
- **무엇이 남는가.** `/` 전체가 저장소 하나다. `/home/user`, `/workspace`, `/usr`, `/etc`, `/bin`이 모두 남는다. 따로 나누면 그 사이의 `rename`이 `EXDEV`가 되어 npm처럼 옮기는 도구가 복사로 바뀌기 때문이다. `/tmp`(Linux tmpfs와 같이 부팅마다 빈다), `/dev`(장치와 pty는 실행 중 상태), `/proc`(합성)은 남기지 않는다. 마운트 지점 디렉터리는 `/`에 남고 그 위의 마운트는 매번 새로 만든다.
- **두 번째 부팅.** 씨앗(seed)은 없는 항목만 만든다. 사용자가 고친 `/etc/hosts`는 덮지 않고, 새 판의 씨앗에 추가된 항목은 다음 부팅에 생긴다. 씨앗 자리에 다른 종류의 파일이 있으면 `SeedError`(경로와 errno)로 부팅이 실패한다. `install_program`은 같은 내용의 자리 표시자가 있으면 아무것도 쓰지 않는다. 형식 판이 다르면 `Store::open`이 `Version` 오류를 내고 부팅이 `KernelBootError("version")`로 실패한다. 자동 이전은 하지 않는다.
- **커밋.** `fsync`, `fdatasync`, `syncfs`, `sync`(이번에 구현), 프로세스 종료(부모가 종료를 알기 전), 첫 미커밋 변경 뒤 `COMMIT_INTERVAL`(1초)의 타이머, 페이지의 `pagehide`(클라이언트의 `syncOnPageHide`), 워커의 `stop`이 커밋한다. 백그라운드 커밋이 실패하면 변경은 남아 있고 다음 간격에 다시 시도한다.
- **유지 보수.** 타이머가 커밋한 뒤 `FileStore::maintain`이 한 단계만 한다. 저널이 16 MiB를 넘으면 체크포인트, 아니면 죽은 바이트가 16 MiB를 넘을 때 죽은 비율 50% 이상인 팩 하나를 압축한다. 더 할 일이 있으면 20 ms 뒤에 다음 단계를 한다. 커널의 팩 상한은 16 MiB이므로 한 단계가 옮기는 양은 8 MiB 이하다.
- **wasm.** `kernel_wasm`이 `system-storage`를 직접 링크한다. 장치 호출은 저장소 시험 모듈과 같은 `storage_device` 가져오기(`system_storage::HostDevice`)다. `kernel_boot(persistent)`가 상태 코드를 돌려주고 JS는 `KernelBootError`(`held-elsewhere`, `corrupt`, `version`, `device`, `seed`)로 바꾼다. `system-storage-wasm`은 형식 자체를 커널 없이 시험하고 재는 모듈로 남긴다.
- **브라우저.** 커널 워커가 부팅 전에 프로젝트의 Web Lock(`vk-storage:<project>`)을 잡고 OPFS 슬롯 장치를 연다. 다른 탭은 `held-elsewhere`를 받는다. 새로고침 직후에는 이전 페이지의 워커가 아직 잠금을 쥐고 있을 수 있으므로 호스트가 잠시 다시 시도한다.

### 6.5 대기와 깨움

지금 커널에는 대기열이 없고 호출자가 `EAGAIN`을 받아 다시 묻는다(확인). 프로세스를 워커로 옮기면 `read`나 `wait4`가 실제로 멈춰야 한다. 이 설계에서 가장 큰 신규 부분이다.

```rust
pub enum SysOutcome {
    Done(i64),                       // 응답을 채널에 쓰고 태스크를 깨운다
    Blocked(Parked),                 // 태스크를 재우고, 깨면 resume과 함께 다시 실행한다
    Exited,                          // exit류. 응답을 쓰지 않는다
}

pub struct Parked { wait: WaitSet, resume: Resume }
pub struct WaitSet { keys: SmallVec<WaitKey>, deadline: Option<Instant> }   // 절대 시각

pub enum Resume {
    Fresh,                           // 진행한 것이 없다
    Written { done: usize },         // write, writev, send가 이미 옮긴 바이트 수
    Connecting,                      // 호스트에 연결을 이미 요청했다
}

pub enum WaitKey {
    Readable(FileId), Writable(FileId),
    ChildOf(Pid), Signal(TaskId), Futex(FutexKey), Timer,
}
```

- **커널은 멈추지 않는다.** 처리기는 끝까지 실행되어 `Done`이나 `Blocked`를 돌려준다.
- **멈추는 것은 호출자다.** 프로세스 워커는 응답이 올 때까지 `Atomics.wait`으로 기다린다.
- **깨우면 이어서 실행한다.** 파이프에 데이터가 쓰이면 `Readable(id)`를 기다리던 태스크의 호출을 저장해 둔 `Resume`과 함께 다시 실행한다.
- **부분 진행은 `Resume`에 남긴다.** 처음부터 다시 실행하는 것만으로는 틀리는 호출이 있다. 64 KiB 파이프에 1 MiB를 쓰는 `write`는 Linux에서 일부를 쓰고 계속 기다렸다가 전체 길이를 돌려준다. 처리기는 옮긴 만큼을 확정하고 `Written { done }`으로 재운다. 바깥으로의 `connect`는 호스트 요청을 한 번만 보내야 하므로 `Connecting`으로 표시한다.
- **기한은 첫 실행에서 정한다.** `epoll_pwait`, `ppoll`, `nanosleep`, `futex`의 상대 시간 제한은 첫 실행 때 절대 시각으로 바꿔 `WaitSet.deadline`에 둔다. 다시 실행할 때 새로 계산하지 않는다.
- **시그널이 대기를 끊는다.** 처리기가 등록된 시그널이면 `EINTR`로 돌려보내고, 이미 옮긴 바이트가 있으면 그 수를 돌려준다. 기본 동작이 종료인 시그널이면 프로세스를 끝낸다.
- **깨움을 잃지 않는다.** 커널이 단일 스레드이므로 준비 상태 확인과 대기열 등록 사이에 다른 처리기가 끼어들지 않는다.
- **시간 제한.** 커널이 타이머 큐를 갖고, 호스트에 "이 시각에 깨워 달라"고 요청한다.

`epoll_pwait`도 같은 방식이다. 관심 목록의 준비 상태를 확인하고, 준비된 것이 없으면 관련된 모든 키로 `Blocked`를 돌려준다.

### 6.6 호스트 경계

커널이 바깥에 요구하는 것은 트레이트 하나로 모인다.

```rust
pub trait Host {
    fn now(&self) -> Timespec;
    fn monotonic(&self) -> Timespec;
    fn random(&mut self, buf: &mut [u8]);
    fn wake_at(&mut self, deadline: Timespec);
    fn storage(&mut self) -> &mut dyn Storage;
    fn start_process(&mut self, pid: Pid, image: ProcessImage) -> Result<(), Errno>;
    fn stop_process(&mut self, pid: Pid);
    fn net_connect(&mut self, conn: ConnId, addr: SocketAddr) -> Result<(), Errno>;
    fn net_send_ready(&mut self, conn: ConnId);
    fn net_recv_ready(&mut self, conn: ConnId);
    fn net_reset(&mut self, conn: ConnId);
    fn port_event(&mut self, event: PortEvent);
    fn watch_ready(&mut self);
}
```

네트워크와 감시 알림은 기본 구현이 있다. 중계가 없는 호스트의 `net_connect`는 `ENETUNREACH`를 돌려준다. 알림은 커널이 호출을 처리하는 도중에 나오므로 호스트는 그 안에서 커널을 다시 부르지 않는다. 브라우저 호스트는 `net_connect`만 바로 답하고 나머지는 서버 루프에 넘겨 호출이 끝난 뒤 처리한다(확인, `packages/browser-host/src/kernel/kernel-host.ts`).

브라우저에서는 wasm 가져오기 함수로, 네이티브에서는 일반 Rust 구현으로 채운다. 테스트는 가짜 호스트를 넣어 시계와 난수를 고정한다.

비동기로 끝나는 일(외부 연결 완료, 프로세스 워커 시작 완료)은 호스트가 나중에 커널의 `host_event` 진입점을 불러 알린다. 그 진입점이 대기열을 깨운다.

## 7. 전송

### 7.1 채널 배치

프로세스마다 `SharedArrayBuffer` 하나를 쓴다. 앞쪽은 제어 영역, 뒤쪽은 데이터 영역이다.

```
Int32[0] signal       전달 대기 중인 시그널이 있으면 0이 아님
Int32[1] fatal        1이면 커널이 죽음, 2이면 커널이 이 채널만 닫음
슬롯 sync:  Int32 state (idle, request, response) + 5.3절의 프레임
슬롯 park:  Int32 state + 프레임
```

채널에는 슬롯이 둘이다. 지금의 채널은 요청 하나만 받는다(확인, `packages/protocol/src/sync-client.ts:59-61`). 그 구조로는 이벤트 루프가 `epoll_pwait`에 걸려 있는 동안 다른 시스템 콜을 보낼 수 없다.

- **`sync` 슬롯.** 곧 끝나는 호출과, 호출자가 일부러 멈추는 호출(`readFileSync`, `spawnSync`의 대기)이 쓴다. 호출자는 `Atomics.wait`으로 기다린다. 기다리는 동안 그 워커에서 다른 JS가 돌지 않으므로 겹치지 않는다.
- **`park` 슬롯.** 이벤트 루프의 `epoll_pwait` 하나만 쓴다. `Atomics.waitAsync`로 기다린다. 걸려 있는 동안에도 `sync` 슬롯은 자유롭다.

클라이언트는 모든 디스크립터를 논블로킹으로 열고, 기다림은 `park` 슬롯의 `epoll_pwait` 하나로 모은다. 메인 스레드의 SDK도 같은 방식이다. 그래서 끝나지 않는 미리보기 소켓 읽기가 에디터의 파일 저장을 막지 않는다. 메인 스레드는 `Atomics.wait`을 쓸 수 없으므로 `sync` 슬롯도 `waitAsync`로 기다리고, 요청을 큐로 직렬화한다. 메인 스레드가 보내는 호출은 논블로킹이라 큐가 막히지 않는다.

`worker_threads`의 스레드는 커널에서 같은 프로세스의 다른 태스크이고 자기 채널을 가진다.

커널 워커에는 공용 초인종 `Int32` 하나가 있다. 커널은 잠들기 전에 "잠듦" 표시를 세우고 채널을 한 번 더 훑은 뒤 `waitAsync`를 건다. 클라이언트는 그 표시가 서 있을 때만 초인종을 울린다. 매 호출마다 울리는 방식보다 처리량이 높았다(P1 실측, 클라이언트 8개에서 초당 390만 회가 528만 회로). 표시를 세운 뒤 다시 훑으므로 깨움을 잃지 않는다.

커널이 함정에 빠지거나 패닉하면 커널 호스트가 모든 채널의 `fatal`을 세우고 깨운다. 클라이언트는 `EIO`로 끝난다. 이 장치가 없으면 시간 제한이 없는 대기가 영원히 걸린다.

### 7.2 돌다가 기다린다

워커 사이의 동기 왕복 비용을 Chrome 158에서 쟀다(P1, 에이전트 실행, M2 Max 12코어, 493회 실행에서 23억 8천만 호출, 체크섬 불일치와 잃은 깨움 0). 값은 호출당 중앙값이다.

| 조건 | 기다리기만 | 2,000회 돌다가 기다리기 |
|---|---|---|
| 클라이언트 1개, 페이로드 0 | 6.3 µs | 0.13 µs |
| 클라이언트 1개, 256바이트 | 6.5 µs | 0.22 µs |
| 클라이언트 1개, 64 KiB | 12.0 µs | 3.6 µs (복사 두 번이 3.0 µs) |

설계대로 만든 커널 루프(채널 N개, 공용 초인종, 256바이트)에서는 다음과 같았다.

| 동시에 바쁜 클라이언트 | 호출당 중앙값 | p99 | 전체 처리량 |
|---|---|---|---|
| 1 | 0.26 µs | 0.83 µs | 초당 343만 |
| 2 | 0.28 µs | 0.91 µs | 초당 617만 |
| 4 | 0.84 µs | 1.5 µs | 초당 385만 |
| 8 | 2.4 µs | 3.6 µs | 초당 329만 |
| 16 | 4.4 µs | 18.7 µs | 초당 280만 |

- **돌다가 기다리는 방식을 쓴다.** 기다리기만 하면 8개에서 35 µs다. 돌기 횟수는 1,000~2,000이 맞다. 200 이하는 무너지고 10,000 이상은 CPU만 더 쓴다. 코어보다 바쁜 워커가 많을 때도 이 범위에서 완만하게 느려졌다.
- **초안의 기대는 틀렸다.** "8개에서 1 µs 미만"은 성립하지 않는다. 커널 워커 하나가 호출을 차례로 처리하므로 대기 시간이 바쁜 클라이언트 수에 비례한다. 이 조건은 모든 클라이언트가 호출만 반복하는 최악의 경우다.
- **그래도 구조는 유지한다.** 파일 호출 50만 번이 8개 경쟁 상태에서도 전송 비용 1.2초다. 실제 프로세스는 호출 사이에 일을 한다. 실제 처리기의 시간이 전송 0.3 µs보다 클 것으로 보이며(추론) 아직 재지 않았다.
- **묶음 호출을 하나 둔다.** 결정 규칙에 따라 확장 시스템 콜 `nuriteo_readfile`을 추가한다. `openat`, `fstat`, `read`, `close`를 한 번의 왕복으로 한다. 의미는 그 네 호출의 합성으로 정의한다. Linux에는 없는 호출이라 대조 대신 무작위 파일 시스템 상태에서 합성과 결과가 같은지 속성 테스트로 확인한다(구현됨, 10,800회 비교). 반환값이 버퍼 크기보다 작으면 파일 끝까지 읽은 것이고, 같으면 잘렸을 수 있으며 `st_size`로 구분한다.
- **쉬는 프로세스는 비용이 없다.** 커널과 클라이언트 16개가 `waitAsync`로 쉬고 있을 때 CPU 사용은 측정되지 않았다.
- **메인 스레드.** `waitAsync` 경로의 왕복은 256바이트에서 0.5~3.5 µs였다.

지금 서버는 25ms마다 확인하고 기본 시간 제한이 1초다(확인, `packages/workers/system-worker.ts:78-95`, `sync-client.ts:55`). 둘 다 없앤다. 멈추는 호출에는 시간 제한이 없고, 끝내는 수단은 시그널과 프로세스 종료다.

### 7.3 커널 워커의 루프

```
반복:
  요청이 있는 채널을 모두 처리한다
  만료된 타이머와 호스트 이벤트를 처리한다
  잠깐 돌며 초인종을 확인한다
  없으면 Atomics.waitAsync(초인종)으로 브라우저 이벤트 루프에 돌아간다
```

`waitAsync`를 쓰는 이유는 커널 워커가 브라우저의 비동기 결과(네트워크 중계, 워커 시작)를 받아야 하기 때문이다. 저장소는 동기이므로 이 루프를 떠나지 않는다.

### 7.4 메인 스레드의 비동기 경로

메인 스레드는 `Atomics.wait`을 쓸 수 없다. 같은 프레임을 같은 종류의 채널에 쓰고 `Atomics.waitAsync`로 응답을 기다린다. 지금의 `requestAsync`는 동기 호출을 감싼 것이라 동작하지 않는다(확인, `packages/protocol/src/async-client.ts:4-6`).

메인 스레드도 커널에게는 프로세스 하나다(pid를 가진 "호스트 프로세스"). 그래서 에디터의 파일 접근이 별도 경로가 아니라 같은 시스템 콜을 탄다.

## 8. 프로세스와 실행기

### 8.1 실행기 인터페이스

```ts
interface Runner {
  run(image: ProcessImage, sys: SyscallClient): never;
}

type ProcessImage = {
  path: string; argv: string[]; envp: string[];
  kind: "script" | "wasm" | "elf";
};
```

커널이 실행 파일의 앞부분을 읽어 종류를 정한다. `#!` 줄이 있으면 그 해석기, wasm 매직이면 wasm 실행기, ELF이면 번역기다. `node_modules/.bin`의 실행 파일은 `#!/usr/bin/env node`로 시작하고, npm의 수명 주기 스크립트는 `sh -c`로 실행된다. 그래서 G1은 내장 프로그램 세 개를 가진다. `node`(JS 실행기), `sh`(지금의 셸을 커널 프로세스로 옮긴 것), `env`(인자를 `PATH`에서 찾아 다시 해석하는 작은 프로그램)다. 해석기 사슬은 네 단계까지 따라간다. 그 밖의 실행 파일은 `ENOEXEC`를 돌려준다.

`PATH` 탐색은 Linux처럼 호출하는 쪽(libc에 해당하는 Node 계층과 셸)이 한다. 커널은 절대 경로나 `dirfd` 기준 경로만 받는다.

압축과 묶음은 `gzip`, `gunzip`, `zcat`, `tar`가 맡는다(`packages/process-runtime/src/coreutils`). 셋 다 Node를 띄우지 않는 보통 프로그램이다. 풀기는 직접 쓴 스트리밍 inflate로 하여 멤버 끝, CRC, 길이를 GNU gzip처럼 검사하고, 압축은 이미 의존성인 fflate의 DEFLATE를 쓴다. `node-native.wasm`의 zlib은 1.3 MB라 유틸리티마다 싣기에 무겁다. 20 MiB 묶음에서 Node 워커 기준으로 `tar -xzf` 0.24초, `tar -czf` 0.60초, `gzip -dc` 0.16초, `gzip -c` 0.63초였고, 같은 일에 Debian의 GNU 도구는 0.11초, 0.61초, 0.10초, 0.56초였다(2026-12-13, 실측). `tar`는 ustar 헤더와 긴 이름용 pax 헤더로 쓰고, ustar, pax, GNU 긴 이름, v7 헤더를 읽는다. 풀 때는 GNU tar의 기본값처럼 앞의 `/`와 마지막 `..`까지를 떼고, `..`가 든 멤버는 거부하고, 위나 밖을 가리키는 심볼릭 링크는 끝에 만든다. `-j`, `-J`, `--zstd`는 해당 압축 프로그램이 없는 Debian과 같은 오류로 끝난다. 장치 파일과 FIFO는 커널에 `mknod`가 없어 `Operation not permitted`로 건너뛴다. 기대값은 다른 유틸리티처럼 Debian의 GNU tar 1.34와 gzip 1.12에서 기록한다(`test/conformance/cases/u-tar.ts`, `u-gzip.ts`).

### 8.2 프로세스 생성은 `spawn`이다

JS 실행기는 `fork`를 할 수 없다. 실행 중인 JS 스택을 복제할 방법이 없기 때문이다. 그래서 확장 시스템 콜 `nuriteo_spawn`을 둔다. 의미는 `posix_spawn`과 같다. 자식의 디스크립터 조작 목록, 프로세스 그룹, 시그널 설정을 인자로 받는다.

`clone`과 `execve`의 번호는 비워 두고 `ENOSYS`를 돌려준다. 번역기 실행기가 생기면 거기서 구현한다. 번역기는 CPU 상태를 복제할 수 있다.

`O_CLOEXEC`가 붙은 디스크립터는 `nuriteo_spawn`에서 닫힌다. `execve`와 같은 규칙이다.

pid 1은 커널 안의 초기 태스크다. 워커가 없고, 고아가 된 프로세스를 물려받아 좀비를 거둔다.

`spawnSync`는 부모가 `sync` 슬롯에서 자식의 파이프들을 `ppoll`로 지켜보며 읽는 루프다. 종료만 기다리면 파이프가 찼을 때 자식이 멈춘다.

`child_process.fork`의 IPC는 `socketpair(AF_UNIX)`와 `NODE_CHANNEL_FD` 환경 변수로 구현한다. jest-worker와 Next가 쓴다(검토 에이전트의 보고). 소켓 쌍은 단계 4에 들어간다.

Node의 `child_process.spawn`은 `nuriteo_spawn` 한 번이 된다. 흐름은 다음과 같다.

1. 부모가 `pipe2`로 표준 입출력용 파이프를 만든다.
2. 부모가 `nuriteo_spawn`을 부른다. 커널이 프로세스 항목과 디스크립터 표를 만든다.
3. 커널이 `Host::start_process`를 부른다. 호스트가 워커와 채널을 만든다.
4. 자식 실행기가 시작해 프로그램을 돌린다.
5. 자식이 `exit_group`을 부르면 좀비가 되고 부모에게 `SIGCHLD`가 간다.
6. 부모가 `wait4`로 상태를 거둔다.

### 8.3 JS 실행기의 이벤트 루프

Node의 이벤트 루프를 `epoll`로 구현한다. Node 자신이 그렇게 한다.

```
반복:
  park 슬롯에 epoll_pwait을 시간 제한 없이 건다
  waitAsync의 프로미스로 브라우저 이벤트 루프에 돌아간다
  깨어나면 준비된 디스크립터마다 콜백을 하나씩 부르고, 부를 때마다 스택을 비운다
  살아 있는 핸들, 타이머, 호스트 작업이 없으면 종료 코드를 정해 exit_group을 부른다
```

- **타이머는 브라우저의 것을 쓴다.** `setTimeout`은 워커의 타이머로 구현한다. 그래서 걸어 둔 `epoll_pwait`을 취소하고 다시 거는 일이 없다.
- **콜백마다 스택을 비운다.** 마이크로태스크는 JS 스택이 비어야 돈다. Node는 콜백 사이에 `nextTick`과 마이크로태스크를 처리하므로 같은 순서를 지킨다.
- **호스트 작업도 살아 있는 핸들이다.** 바깥 `fetch`처럼 커널이 모르는 비동기 작업은 실행기가 개수를 센다. 세지 않으면 npm이 레지스트리 응답을 기다리는 중에 프로세스가 끝난다.
- **처리되지 않은 거부.** `unhandledrejection`을 Node의 기본 동작(오류 출력과 종료 코드 1)으로 옮긴다.

지금은 "마이크로태스크 8번과 `setTimeout` 한 번"으로 끝났는지를 추정한다(확인, `cli-evaluator-process.ts:560-567`). 새 루프에서는 프로세스가 끝나는 조건이 Node와 같다.

`epoll_pwait`을 `waitAsync`로 기다리는 이유는 프로세스 워커가 브라우저 이벤트 루프로 돌아가야 네이티브 `import()`와 `WebAssembly` 비동기 컴파일을 쓸 수 있기 때문이다. 그 결과로 실행된 JS가 `readFileSync`를 불러도 `sync` 슬롯이 비어 있다.

### 8.4 시그널 전달

JS는 실행 중에 끊을 수 없다. 그래서 시그널은 두 지점에서 전달된다.

- **시스템 콜 경계.** 채널의 `signal` 칸이 0이 아니면 클라이언트가 시스템 콜 전후에 처리기를 부른다.
- **대기 중.** 커널이 대기를 `EINTR`로 끊는다.

셸(`sh`, `bash`)은 시그널을 dash와 bash의 규칙대로 받는다(Debian bookworm의 dash 0.5.12, bash 5.2와 대조, `packages/process-runtime/test/signals.test.ts`).

- **`sh -c`와 스크립트.** dash처럼 `SIGINT`를 잡아 두고 포그라운드 자식이 끝나기를 기다린 뒤 `SIGINT`로 죽는다. 표준 입력에서 명령을 읽는 `sh`는 잡지 않는다. `( )`, 명령 치환, 파이프라인의 각 단계도 같다. 셸 안에서 도는 하위 셸이든 자식 셸 프로세스든 같다.
- **`bash`.** 비대화형 bash는 기다린 뒤 자식이 `SIGINT`로 죽었을 때만 죽는다(wait-and-cooperative-exit). 자식이 신호를 잡고 정상 종료하면 다음 명령으로 간다. 명령 치환은 예외로, 끝난 뒤 bash가 죽는다. `SIGQUIT`는 자신만 무시하고 자식에게는 기본 동작으로 넘긴다.
- **트랩.** 부모가 `trap 'cmd' INT`를 걸면 dash의 하위 셸은 `SIGINT`가 기본 동작이라 곧바로 끝나고, 부모의 트랩이 그 뒤에 한 번 돈다. bash의 하위 셸은 자식을 기다린다. `trap '' INT`로 무시한 신호는 하위 셸과 자식에서도 무시된다. 시작할 때 무시된 신호는 비대화형 셸에서 트랩으로 바꿀 수 없다.
- **비동기 목록.** 작업 제어가 없으면 `SIGINT`와 `SIGQUIT`를 무시한다. dash는 그 자식도 무시하고, bash는 복합 명령이 실행하는 자식을 기본 동작으로 되돌린다. `wait`는 트랩이 걸린 신호에 128+N으로 돌아온다.
- **내장 명령만 도는 루프.** 시스템 콜이 없어도 셸이 매 반복과 매 파이프라인 앞에서 신호 칸을 확인하므로 `while :; do :; done`도 `SIGINT`로 끝난다.
- **대화형 셸의 보고.** 포그라운드 작업이 `SIGINT`로 죽었을 때만 줄을 바꾼다. 신호를 잡고 130으로 끝난 작업에는 줄을 바꾸지 않는다. 그 밖의 신호는 bash처럼 `Killed`, `Terminated`, `Segmentation fault` 따위를 출력하고 `SIGPIPE`는 출력하지 않는다. 커널은 코어 파일을 쓰지 않으므로 `(core dumped)`는 붙이지 않는다. 백그라운드 작업은 `Done`, `Exit N`, 신호 이름으로 보고한다.

시스템 콜 없이 도는 JS 무한 루프는 `SIGINT`를 받지 못한다. `SIGKILL`은 다르다. 호스트가 워커를 강제 종료하고 커널이 좀비로 만든다. 터미널의 Ctrl+C는 먼저 `SIGINT`를 보내고, 정해진 시간 안에 반응이 없으면 UI가 강제 종료를 제안한다.

### 8.5 Node 계층은 Node 자신의 JS 라이브러리를 쓴다

조사 결과 지금의 `node-runtime`은 얕다(확인). ESM을 정규식으로 다시 써서 실행하고, `net`, `tls`, `child_process`, `worker_threads`가 껍데기다. 직접 다시 쓰는 길(N1)과 Node의 `lib/`를 가져오는 길(N2)을 P3 실험으로 비교했고 N2를 택한다.

- **Node v24.17.0의 `lib/`가 수정 없이 Chrome 워커에서 떴다.** 직접 쓴 바인딩 약 940줄 위에서 Node의 모듈 170개, 약 8만 줄이 돌았다(P3, 에이전트 실행). 부트스트랩, `stream`, `fs`, `net`, 실제 `http` 서버와 클라이언트, CommonJS 로더가 동작했고 `child_process.spawn`과 `fork`가 바인딩까지 도달했다.
- **일의 모양이 바뀐다.** Node API를 흉내 내는 대신 `internalBinding`을 시스템 콜 위에 구현한다. npm과 Vite가 필요로 하는 바인딩은 54개, 멤버는 약 850~900개다. 약 600개는 시스템 콜이나 웹 API를 얇게 감싸고, 약 270개는 wasm 라이브러리가 필요하다(에이전트의 추정).
- **wasm 라이브러리.** HTTP 해석은 Node가 이미 갖고 있는 llhttp wasm(52.7 KB)으로 동작했다. 압축과 암호는 같은 Node 타르볼의 C 소스를 `node-native.wasm` 하나로 묶는다. 브라우저의 암호와 압축 API는 비동기뿐이라 Node의 동기 API를 채울 수 없다. TLS는 커널 안의 연결이면 같은 OpenSSL이 하고, 커널 밖으로 나가는 연결이면 9.1절의 다리가 대신한다.
- **암호는 Node가 쓰는 OpenSSL 그 자체다.** OpenSSL 3.5.7(`deps/openssl`, 어셈블리 없는 linux-elf 구성, `no-threads`)과 Node의 `ncrypto`를 Zig로 wasm에 넣었다. 그 위의 `native/openssl.cc`가 `src/crypto/*.cc`에서 V8을 뺀 부분이다. 그래서 결과와 오류 문자열이 호스트 Node와 바이트 단위로 같았다(확인, 차등 스크립트). 크기는 1,374,073에서 3,516,464바이트로 늘었다. AES는 `OPENSSL_AES_CONST_TIME`의 상수 시간 구현이고, 그 대신 AES-GCM이 약 16 MB/s다(확인). 1024비트 DH 매개변수 생성이 호스트의 약 13배로 보였던 것은 표본 편차다. 후보 하나의 93%가 1024비트 Montgomery 거듭제곱(Miller-Rabin 1라운드)이고 후보당 비용은 RSA 서명과 같은 6.6~6.7배다. 실행마다 후보 수가 1189~13188개로 퍼져 한 번의 비교가 크게 흔들린다(확인). 원인은 bignum 전체의 속도다(32비트 limb, `bn_mul_mont` 어셈블리 없음, wasm에 64x64→128 곱셈 없음). wasm32에서 `SIXTY_FOUR_BIT`로 빌드하면 DH와 RSA가 1.3배 빨라졌지만 OpenSSL 전체의 `BN_ULONG`을 바꾸므로 넣지 않았다(측정, 정확성은 검증하지 않음). 무작위 값은 커널의 `getrandom`이 OpenSSL의 DRBG를 채운다. 빌드는 macOS와 Linux 컨테이너에서 같은 해시를 낸다(확인).

`internalBinding('crypto')`의 구현 상태.

| 멤버 | 구현 | 검증 |
|---|---|---|
| `Hash`, `Hmac`, `oneShotDigest`, `HashJob`, `HmacJob`, `getHashes` | 이름과 별칭과 목록은 OpenSSL의 것이다(`native/digest.cc`). 계산은 wasm에서 더 빠른 쪽이 한다. MD5, SHA-1, SHA-3, SHAKE, BLAKE2는 `native/crypto.zig`, SHA-2, RIPEMD-160, SM3와 나머지는 OpenSSL의 EVP. HMAC은 OpenSSL | Node 테스트, 차등, `test/bench-digest.ts` |
| `CipherBase`, `getCiphers`, `getCipherInfo` | OpenSSL. 기본 공급자의 모든 암호(AES 전 모드, ChaCha20-Poly1305, 3DES 등). 레거시 공급자의 암호는 호스트처럼 `ERR_OSSL_EVP_UNSUPPORTED` | 차등, Node 테스트 |
| `PBKDF2Job`, `ScryptJob`, `HKDFJob`, `Argon2Job`, `RandomPrimeJob`, `CheckPrimeJob` | OpenSSL. 비동기 작업은 루프의 다음 차례에 동기로 돈다(스레드 풀이 없다) | RFC 6070, 7914, 5869, 차등 |
| `KeyObjectHandle`, `createNativeKeyObjectClass`, 키 쌍 생성 작업 | OpenSSL. RSA, RSA-PSS, EC(OpenSSL의 모든 곡선), Ed25519, Ed448, X25519, X448, DSA, DH. PEM, DER, PKCS#1, PKCS#8(암호화 포함), SPKI, SEC1, JWK, 원시 키 | 차등, 호스트 Node와 양방향 교차 검증 |
| `Sign`, `Verify`, `SignJob`, `publicEncrypt` 등 넷, `ECDH`, `DiffieHellman`, `DHBitsJob`, `ECDHBitsJob` | OpenSSL | 차등, 교차 검증, `jose`와 `jsonwebtoken` |
| `AESCipherJob`, `ChaCha20Poly1305CipherJob`, `RSACipherJob`, `KmacJob`, `RSAKeyExportJob`, `ECKeyExportJob` | OpenSSL. 다만 4 KiB 이상의 비동기 AES-CTR, AES-CBC, AES-GCM 작업은 엔진의 SubtleCrypto가 한다(부트스트랩 전에 잡아 둔 것). 결과는 비트 단위로 같고, 엔진이 거부하면 OpenSSL로 다시 돌려 Node의 오류를 낸다. 동기 API, 4 KiB 미만, AES-192, KW, OCB, 감기는 CTR 카운터는 OpenSSL이다. 문턱은 측정값이다. OpenSSL은 크기와 무관하게 15~16.5 MB/s이고 엔진은 호출당 약 15 us(Chrome)~300 us(바쁜 Node 워커)의 고정비 뒤에 1~7 GB/s라, 4 KiB에서 엔진이 늘 절반 이하의 시간이었다. 16 MiB GCM이 2.84 s에서 8 ms가 됐다 | Node의 `test-webcrypto-*`, 경계 주변 24개 크기의 차등 시나리오, Chrome 158에서 1080건 비교 |
| `certVerifySpkac` 등 SPKAC, `setFipsCrypto` | OpenSSL | Node 테스트 |
| ML-DSA, ML-KEM, SLH-DSA: 키 생성, 가져오기와 내보내기(원시 seed, JWK 포함), 서명과 검증(context 문자열), `KEMEncapsulateJob`, `KEMDecapsulateJob`, WebCrypto | OpenSSL과 `native/pqc.cc`. WebCrypto의 SLH-DSA는 Node 24.17.0에도 없다 | 차등, 호스트와 양방향 교차 검증, Node의 PQC 테스트 |
| `parseX509`와 `X509Certificate`의 모든 접근자와 검사 | OpenSSL과 `native/x509.cc` | `test/fixtures/keys`의 인증서 30개와 키 23개로 차등, `test-crypto-x509.js`(MessagePort 복제 부분 제외) |
| `SecureContext`, 루트 저장소(`getBundledRootCertificates` 등), `getSSLCiphers` | OpenSSL과 `native/tls.cc`. 루트 저장소는 Node가 싣는 `src/node_root_certs.h`(Mozilla 목록 145개)를 그대로 넣었다. `NODE_EXTRA_CA_CERTS`와 `--use-system-ca`는 게스트의 파일을 읽는다. 저장소는 실제 TLS 연결이 처음 필요로 할 때 만든다(인증서 파싱 약 20 ms) | 차등 시나리오, Node의 `test-tls-*` |
| `setEngine`, `setEngineKey`, `setClientCertEngine` | 엔진 API는 있으나 wasm에는 공유 객체를 읽을 길이 없어 어떤 엔진도 읽히지 않는다. 오류는 OpenSSL의 것이고, 오류 스택의 DSO 항목만 호스트와 다르다 | 차등 |
| `secureHeapUsed`, `secureBuffer` | 보안 힙이 없다(`OPENSSL_NO_SECURE_MEMORY`, wasm에는 mlock도 보호 페이지도 없다). `--secure-heap`을 주면 Node가 초기화에 실패했을 때처럼 "Unable to initialize openssl secure heap."을 쓰고, 사용량은 0이다 | 차등 |
| `getOpenSSLSecLevelCrypto` | OpenSSL(기본값 2) | Node 테스트 형식의 확인 |

OpenSSL의 명령줄 옵션(`--openssl-config`, `--tls-cipher-list`, `--use-system-ca`, `--secure-heap` 등)은 OpenSSL이 있는 빌드의 표로 생성하고, Node의 `CheckOptions` 오류를 같은 문장으로 낸다. 설정 파일은 읽지 않는다. 없는 파일은 Node처럼 무시하고, 있는 파일을 주면 crypto를 읽을 때 `ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED`로 실패한다.
- **HTTP/2는 Node가 쓰는 nghttp2 그 자체다.** nghttp2 1.69.0(`deps/nghttp2`, `nghttp2.gyp`의 파일 26개)과 `native/http2.c`를 `node-native.wasm`에 넣었다. `http2.c`는 `src/node_http2.cc`의 nghttp2 쪽이다. Node가 거는 콜백마다 `http2.*` 가져오기를 부르고, 프레임 필드를 표로 펼치고, Node의 묶은 헤더 문자열로 제출하고, 세션별 할당량을 센다. 그 위의 `bindings/http2.ts`가 `node_http2.cc`의 나머지를 메서드 단위로 같은 순서로 옮긴 것이다. 그래서 바이트가 호스트 Node와 같다. 손으로 쓴 HTTP/2 상대(원시 프레임, 리터럴 HPACK)가 받은 프레임이 양쪽에서 같았다(확인, `test/net/http2.test.ts`의 `http2-wire-*`).
- **세션은 아무 스트림 핸들이나 소비한다.** `onread`와 `writev`만 있으면 된다. Node의 `Http2Session`이 `StreamBase`에 리스너를 얹는 자리다. 데이터는 nghttp2로, 오류와 EOF는 소켓 자신의 JS로 간다. 쓰기는 한 번의 `writev`다. TCP, `js_stream`, 그리고 실제 TLS를 하는 `tls_wrap` 위에서 고치지 않고 돈다(확인, `tls-http2` 시나리오).
- **콜백은 `MakeCallback`의 규칙을 따른다.** 콜백 범위 밖이면 `Loop.callback`으로 부르고 매번 틱을 비운다. 바인딩 메서드 안이나 쓰기 즉시 작업의 범위 안이면 자원의 프레임에서 부르고, 예외는 바깥 호출이 돌아갈 때 던진다. 상태 버퍼는 보통 타입 배열이다(Chrome의 웹 API는 `SharedArrayBuffer` 위의 뷰를 거부한다).
- **처음 쓸 때만 싣는다.** `node:http2`를 불러오기만 하면(undici가 그렇다) `node-native.wasm`을 만들지 않는다. 세션을 처음 만들 때 공유 인스턴스를 만든다. `node -e 0` 스폰 비용은 변하지 않았다.

`internalBinding('http2')`와 이웃 바인딩의 구현 상태.

| 기능 | 구현 | 검증 |
|---|---|---|
| h2c 클라이언트와 서버, 요청과 응답 헤더, 트레일러, 103 | nghttp2 | 호스트 Node와 차등(별도 프로세스 둘), Node 테스트 |
| 흐름 제어와 역압 | JS가 읽은 만큼만 `WINDOW_UPDATE`. 쓰기 중에는 수신을 멈춘다 | 5 MiB 양방향, 멈춘 읽기, 차등 |
| `RST_STREAM`, `GOAWAY`, `PING`, `SETTINGS`(확인 콜백, 사용자 설정), `PRIORITY`, `ALTSVC`, `ORIGIN` | 구현 | 차등, Node 테스트 |
| 서버 푸시, 호환 API(`Http2ServerRequest`, `Http2ServerResponse`) | 구현 | 차등, Node 테스트 |
| `respondWithFile`, `respondWithFD` | `stream_pipe`와 읽을 수 있는 `FileHandle`(64 KiB씩 `pread64`) | Node 테스트 |
| 일반 Duplex 위의 세션(`createConnection`, HTTP/2 안의 HTTP/2) | `js_stream`의 `JSStream` | Node 테스트 |
| `PerformanceObserver`의 `http2` 항목 | 구현 | Node 테스트 |
| `AsyncLocalStorage` | 자원은 `Http2Session`, `Http2Stream`, `Http2Ping`, `Http2Settings` | `async-context-scenarios/als-http2.cjs` |
| TLS 위의 HTTP/2(`createSecureServer`, `connect('https://…')`, ALPN `h2`, `allowHTTP1`) | 실제 `tls_wrap` 위(9.1절). 커널 안의 연결만이다. 바깥 호스트로는 다리가 HTTP/1.1만 넘긴다 | 두 프로세스 차등 시나리오(`tls-http2`), TLS가 필요한 Node 테스트 26개 중 25개 통과, 1개는 h2load가 없어 건너뜀 |
| `async_hooks`의 자원 이벤트, `NODE_DEBUG_NATIVE`, 힙 스냅샷 | 없다. 계층 전체의 한계다 | |

Node의 `test-http2-*` 270개 중 실행한 208개에서 205개가 통과한다. 실행 전에 거른 60개는 플래그가 필요한 33개, TLS가 필요한 26개, `worker_threads` 1개다. 2개는 `mkfifo`가 없어 스스로 건너뛴다. 실패 셋은 `async_hooks` 이벤트 둘과 힙 스냅샷 하나다(확인, `pnpm test:node-layer-suite`). TLS가 실제가 된 뒤(vk/crypto-x509) TLS가 필요한 26개를 거르지 않는다. 22개가 통과하고, 1개는 h2load가 없어 건너뛰고, 3개는 계산된 이름으로 픽스처를 읽어 여전히 걸러지지만 따로 돌리면 통과한다. 이 브랜치의 측정은 227개 통과, 3개 실패, 3개 건너뜀이고 실패 셋은 TLS를 풀기 전과 같은 테스트다(확인). 이 테스트가 커널의 차이 하나를 드러냈다. FIN 뒤에 RST가 오면 Linux의 읽기는 파일 끝을 돌려주는데(`SOCK_DONE`) 커널은 `EPIPE`를 돌려줬다. 고쳤고 차등 스크립트가 Linux와 같다(확인). `@grpc/grpc-js` 1.14.7 서버와 클라이언트(단항, 세 가지 스트리밍, 상태와 메타데이터), `undici` 8.14.1의 h2c(`h2Options.useH2c`)가 호스트 Node와 같은 출력을 냈다(확인, `test:node-layer-net-packages`).
- **상수는 표에서 생성한다.** 실험에서 호스트(macOS)의 값이 섞여 `O_CREAT`가 깨졌다. 5.2절의 표가 유일한 출처다.
- **라이선스.** Node는 MIT이고 저작권 고지를 함께 배포한다. 함께 넣는 의존성도 각자의 고지를 따른다.

**ESM은 브라우저의 모듈 연결을 쓴다.** Node의 ESM 연결 부분은 V8의 모듈 API에 묶여 있어 그대로 쓸 수 없다. 해석과 로드는 Node의 코드를 유지하고, 연결은 P4 실험에서 검증한 방식으로 바꾼다.

- 서비스 워커가 `/__vfs/<실제 경로>`를 커널의 파일로 응답한다. 프로세스 워커는 네이티브 `import()`를 쓴다.
- 순환 가져오기, 살아 있는 바인딩, 최상위 `await`가 호스트 Node와 같은 결과를 냈다(P4, Chrome 158).
- 실제 Vite 8의 진입 그래프가 이 방식으로 연결됐다. 로드 시간은 중앙값 85 ms였다(7회, 81~96 ms).
- 모듈 해석은 서비스 워커가 아니라 커널 옆에서 한다. 파일 읽기는 순수하고 반복 가능해야 한다. 서비스 워커가 재시작하면 같은 요청이 다시 온다.
- 제공 시점에 소스를 변환한다. 지정자를 가상 URL로, `import.meta.url`을 `file://`로, 계산된 `import()`를 실행 시 해석 함수로 바꾸고, CommonJS를 ESM 겉모습으로 내보낸다. 목록은 P4 산출물에 있다.
- 아직 `import`하지 않은 ESM을 `require`로 동기 로드하는 것은 이 방식으로 안 된다. 그 경우에만 지금의 변환 방식 로더를 대체 경로로 쓴다.

**엔진의 한계는 어느 길로 가도 남는다.**

| 한계 | 영향 | 대응 |
|---|---|---|
| 엔진이 비동기 컨텍스트를 이어 주지 않는다. Chrome 158에는 `AsyncContext`도, 그것을 켜는 플래그도 없다(확인) | `AsyncLocalStorage`. Next가 요청마다 의존한다 | 세 가지를 JS로 한다. 첫째, `Promise.prototype.then`이 등록 시점의 프레임을 기억해 콜백을 그 안에서 부르고, `Promise.reject`와 던진 `then` 콜백은 거절된 약속에 그 프레임을 남겨 `'unhandledRejection'` 처리기가 그 안에서 돈다. 둘째, 게스트 소스의 `await x`를 `__vkA(await(__vkv=x,__vkf=__vkF(),__vkv),__vkf,...)`로 바꾼다. 프레임은 피연산자를 평가한 뒤에 읽으므로 호출된 함수 안의 `enterWith`가 V8처럼 호출자에게 이어진다. 거절된 `await`가 떨어지는 `catch`와 `finally`, `for await`의 암묵적 대기, `await using` 블록의 해제도 프레임을 되돌린다. 이미 바뀐 소스(바뀐 함수의 `toString`)는 다시 바꾸지 않는다. 바꾸는 자리는 경로마다 하나다. CommonJS, `vm`, `new Function`과 `AsyncFunction`, 직접 `eval`의 문자열 리터럴, `require(esm)`은 계층이, 브라우저가 연결하는 ES 모듈(정적 그래프, `import()`, 워커 진입점)은 모듈 도우미가, `--input-type=module`과 `data:` 모듈은 `EsmRuntime`이 바꾼다. `import()`가 평가하는 모듈은 맨 앞의 `__vk_rt.enter()`로 그 호출의 프레임에서 시작한다(1행만 16열 밀린다). 셋째, 바인딩이 게스트를 부르는 길은 `Loop.callback(resource, fn)` 하나이고, 자원(`bindings/async-wrap.ts`의 `AsyncWrap`)이 만들어질 때의 프레임에서 부른다. Node의 `MakeCallback`과 같다. 호스트 Node 24.17.0을 기준으로 한 시나리오(`test/async-context-scenarios/`)가 바이트 단위로 같다(확인). 남은 차이: 엔진이 부르는 thenable의 `then`(비동기 함수가 thenable을 반환하거나 `then` 처리기가 thenable을 반환할 때)은 직전 프레임에서 돈다. 동시에 진행 중인 `import()`가 여럿이면 모듈 최상위는 가장 나중 호출의 프레임을 쓴다. 런타임 문자열의 간접 `eval`은 바꾸지 않는다. Node의 `lib/`는 바꾸지 않는다(`stream`, `events.on`, 웹 스트림 시나리오는 같았다). 변환 결과는 삽입 위치의 목록으로 `/home/user/.cache/nuriteo/await-plans`에 내용 해시를 키로 남겨 다른 프로세스와 다음 세션이 다시 파싱하지 않는다(`await-store.ts`). 모듈 도우미는 같은 계획을 자기 출처의 IndexedDB에 둔다. 비용: 같은 여정과 픽스처로 번갈아 잰 `next build`와 탭 메모리(주 렌더러 `phys_footprint`, 개발 서버 유휴와 빌드 최대)는 바꾸기 전과 잡음 안에서 같다(확인, 6회씩). 한때 보인 빌드 0.2–0.8초는 계획 저장소의 칸 충돌이었다. 키가 재작성기 코드를 포함하므로 바꾼 뒤 TypeScript의 `typescript.js`(6 MB, 파싱 약 185 ms)가 다른 소스와 한 칸을 다투어 프로세스마다 다시 파싱됐다. 이제 키마다 칸 후보가 넷이다. 한때 보인 최대 메모리 약 250 MiB는 같은 범위에서 테스트 여정에 더한 쿠키 방문 단계가 개발 서버에서 만든 일시 최대이고, 런타임 비용이 아니다(확인). `await`마다 늘어난 코드는 Next `dist` 전체에서 0.55 MB(2%)다 |
| 엔진이 프로미스 수명 이벤트를 알려 주지 않는다 | `async_hooks`의 프로미스 훅, `v8.promiseHooks` | 훅 등록은 받고 부르지 않는다. React 개발 빌드의 비동기 디버그 정보가 비게 된다 |
| 워커 안에 두 번째 실행 영역을 만들 수 없다 | `vm` 컨텍스트 | 컨텍스트 객체를 `with`로 이 영역의 스코프 앞에 둔다. 최상위 `var`와 함수 선언은 실행 뒤 객체에 옮긴다. webpack이 파서마다 컨텍스트를 만든다. 격리는 없다 |
| 모듈을 동기로 연결할 수 없다 | 아직 연결되지 않은 ES 모듈의 `require()` | 계층이 acorn으로 모듈을 함수 본문으로 바꿔 평가한다(`require-esm.ts`). 안쪽 스코프가 같은 이름을 선언한 가져오기는 시작할 때 한 번 복사되고, 나중에 브라우저가 정적으로 연결하면 두 번째 인스턴스가 된다 |
| 마이크로태스크 큐를 동기로 비울 수 없다 | 프로미스 작업 안에서 예약한 `nextTick`의 순서가 Node와 다르다 | 같은 차례에 만료된 타이머 사이에서는 Node와 같다. 계층의 `runMicrotasks`가 그 자리에서 작업을 끝내고, 남은 타이머는 엔진이 마이크로태스크를 비운 뒤 다음 작업에서 돈다. Next의 빠른 `setImmediate`가 Cache Components로 페이지 두 개를 함께 미리 렌더링할 때 이 순서에 기댄다. 같은 차례의 `setImmediate` 사이와 `process._tickCallback()` 안에서는 여전히 다르고, 받아들인다 |
| 프로미스 상태, 프록시 대상을 JS에서 읽을 수 없다 | `util.inspect` 출력이 다르다 | 받아들인다 |

### 8.6 네이티브 패키지는 wasm 판으로 바꾼다

`process.arch`가 `wasm32`이면 npm이 wasm 바인딩을 스스로 고르지만, 그렇지 않은 패키지가 있다(P6, 실행 결과).

| 패키지 | 문제 | 동작이 확인된 대체 |
|---|---|---|
| lightningcss | wasm 대체 경로가 없고 Vite 8이 CSS 압축에 기본으로 쓴다. 없으면 `vite build`가 실패한다 | `lightningcss-wasm` 별칭. 결과물이 네이티브와 바이트 단위로 같았다 |
| esbuild | `wasm32`에서 설치 스크립트가 실패해 `npm install` 전체가 실패한다. Vite 5~7과 tsx가 해당한다 | `esbuild-wasm` 별칭, 또는 버전이 맞는 `ESBUILD_BINARY_PATH` |
| rollup (네이티브) | 바인딩을 찾지 못한다 | `@rollup/wasm-node` |
| `@swc/core` | wasm 대체 전에 네이티브를 먼저 불러 실패한다 | `@swc/wasm` |

npm에는 전역 별칭 설정이 없다. 그래서 환경이 대체표를 갖고 모듈 해석 단계에서 적용한다. 해석이 커널 옆 한 곳에서 일어나므로(8.5절) 적용 지점도 한 곳이다. 대체표는 데이터 파일이고, 목록에 없는 네이티브 패키지는 실패 원인을 알려 주는 오류를 낸다.

Rolldown의 wasm 바인딩이 Node 계층에 요구하는 것은 `node:wasi`(파일 접근이 커널에 닿아야 한다), `worker_threads`(빌드에서 2개, dev에서 5개), 공유 메모리(인스턴스마다 1 GiB 예약), 13 MB wasm의 동기 컴파일이다(P6, 추적 결과).

wasm 바인딩은 네이티브보다 느리다. 3,014개 모듈 빌드가 호스트 Node에서 네이티브 0.6~1.2초, wasm 2.6~5.7초였다(P6). 측정 중 기기 부하가 커서 에이전트가 미확정으로 표시한 값이고 브라우저에서는 재지 않았다.

### 8.7 `worker_threads`와 `node:wasi`

Rolldown의 wasm 바인딩이 Chrome에서 로드되고 `vite build`가 호스트 Node와 바이트 단위로 같은 결과를 냈다(가장 작은 프로젝트와 React 예제, 실행 결과). 그 경로에서 정한 것은 다음과 같다.

- **Node의 워커 스레드는 같은 프로세스의 커널 스레드다.** 스레드마다 Node 계층을 하나 더 띄운 엔진 워커가 있고, 커널에서는 자기 태스크와 채널을 갖는다. pid, 디스크립터 표, cwd는 프로세스와 같다. 프로세스 워커의 CSP는 페이지 경로의 스크립트를 막으므로 중첩 워커를 만들 수 없다. 그래서 호스트(커널 워커)가 스레드 워커를 만든다. 스레드는 `exit`로 끝나고, 프로세스의 `exit_group`은 모든 스레드를 끝낸다.
- **메시지 포트는 엔진의 포트다.** Node의 `MessagePort`는 엔진의 포트에 Node의 프로토타입을 씌운 것이다. 그래서 `SharedArrayBuffer`, 공유 `WebAssembly.Memory`, `WebAssembly.Module`, 포트가 Node처럼 전송된다.
- **스레드의 마지막 메시지는 `fin`이다.** 엔진은 포트 하나 안에서만 순서를 지킨다. 스레드가 끝날 때 가진 모든 포트에 `fin`을 보내고, 부모는 그것을 다 받은 뒤 `exit`를 낸다.
- **포트마다 공유 메모리 받은편지함이 있다.** `Atomics.wait`에 멈춘 워커는 엔진의 메시지를 받지 못한다. 그래서 전송할 것이 없는 메시지는 V8 직렬화 형식으로 받는 쪽의 받은편지함에 넣는다. 그러면 `receiveMessageOnPort`가 동기로 읽을 수 있다. tinypool과 Piscina가 이 방식으로 작업을 받는다.
- **`node:wasi`는 uvwasi를 커널 시스템 콜 위로 옮긴 것이다.** 경로 샌드박스와 오류 번호 변환을 포함한다.
- **공유 메모리 비용은 예약이다.** Rolldown은 초기 1 GiB, 최대 4 GiB인 공유 메모리를 만든다. Chrome에서 건드리지 않은 메모리는 약 1 MB만 쓴다. 건드린 만큼 상주한다. 한 워커에 124개까지 공존했다(실행 결과). 크기는 바인딩 로더에 고정되어 있고 바꾸는 환경 변수가 없다.

## 9. 네트워크와 미리보기

### 9.1 소켓

- **루프백.** `AF_INET`과 `AF_INET6`의 `127.0.0.1`과 `::1`, 그리고 `AF_UNIX`를 커널 안에서 처리한다. 지금의 `PortTable`을 소켓 객체로 다시 만든다. 지금은 연결이 해제되지 않고 EOF와 빈 버퍼를 구분하지 못한다(확인, `net/port_table.rs:194-207`).
- **바깥 TCP.** 브라우저는 임의의 TCP 연결을 열 수 없다. `Host::net_connect`가 중계 서버를 통해 연결하고, 중계가 없으면 `ENETUNREACH`를 돌려준다. 중계는 선택 사항이다.
- **중계는 바이트를 당겨 간다.** 게스트가 보낸 바이트가 빈 중계 버퍼에 들어오면 커널이 `net_send_ready`를 부르고, 호스트가 `Kernel::net_take`로 가져간다. 중계 버퍼가 256 KiB를 넘으면 게스트의 쓰기가 기다린다. 받은 바이트는 `net_give`로 넣는다. 커널은 게스트의 수신 버퍼(`SO_RCVBUF`)에 들어가는 만큼만 받고, 호스트는 나머지를 `net_recv_ready` 뒤에 다시 낸다(확인, `crates/system-core/src/kernel.rs`, 2 MiB 에코에서 짧게 받은 횟수 60, `pnpm test:processes-net`).
- **바깥 HTTP.** 초안은 "Node의 `https` 클라이언트가 브라우저 `fetch`를 쓴다"고 했는데 성립하지 않는다. npm은 요청마다 `tls.connect`로 실제 TLS 소켓을 연다(P3, npm 11.21.3 소스). 레지스트리는 단순 `GET`에는 응답하지만 사전 요청(`OPTIONS`)에는 404를 돌려주므로 npm 전용 헤더가 붙은 요청은 브라우저에서 실패한다(P3, curl과 Chrome에서 확인).
- **대응은 TLS 자리의 다리다.** P7 실험이 이 방식을 확인했다. 실제 npm 11이 `vite@8`과 React를 중계 없이 설치했고, 모든 요청을 실제 Chrome 158의 `fetch`가 수행했으며, 결과 `node_modules`와 `package-lock.json`이 일반 설치와 바이트 단위로 같았다(에이전트 실행, 프로젝트 9개 비교에서 차이 0).
  - **넘어가는 것은 바이트 스트림이다.** `tls` 바인딩이 `open {conn, host, port, servername}`, 양방향 `data`, `end`를 호스트로 넘긴다. 열자마자 `secureConnect`를 내고 `authorized`는 참, `alpnProtocol`은 거짓으로 보고한다. DNS와 인증서는 쓰이지 않았다.
  - **호스트가 HTTP/1.1을 해석하고 헤더 정책을 적용한다.** 정책은 표 하나다. `accept`는 보내고, 사전 요청을 유발하는 `npm-command`, `npm-auth-type`, `pacote-*`, `if-modified-since`, `authorization`은 뗀다. 응답은 `content-encoding` 없이 길이를 다시 계산해 돌려준다. 연결 유지가 필요하다. 요청 254개 중 163개가 연결을 재사용했다.
  - **브라우저가 막은 요청은 403으로 답한다.** 연결을 끊으면 npm이 71초 동안 재시도했고, 403과 JSON 오류로 답하면 0.42초 만에 URL과 함께 실패했다.
  - **응답은 흘려보낸다.** npm은 설치에서 전체 메타데이터를 받도록 고정돼 있어 이 작은 프로젝트에서도 86 MB였다.
  - **기본 npm 설정.** `audit=false`, 프록시 설정 없음.
  - **Node의 내장 `fetch`도 같은 `tls.connect`를 거친다.** 다리 하나가 둘을 덮는다.
- **중계가 필요한 것.** `npm audit`, 로그인과 배포, 사설 레지스트리, git 의존성과 GitHub 타르볼, `node-gyp`의 헤더 내려받기다. 선택 기능으로 둔다.
- **구현(게스트 안의 실제 npm).** Chrome에서 Node v24.17.0 배포판의 npm 11.13.0이 수정 없이 `registry.npmjs.org`에서 설치한다. 다음 항목은 모두 구현에서 확인했다(`test:npm-chrome`, `test:node-layer-net`, `npm-compare.ts`).
  - **HTTP/2는 다리를 건너지 못한다.** 다리는 ALPN을 협상하지 않고 중계는 HTTP/1.1만 읽는다. 브라우저의 `fetch`가 바깥에서 HTTP/2를 쓰더라도 그것은 브라우저의 일이고 게스트에게는 HTTP/1.1 바이트만 보인다. 그래서 바깥 호스트로의 `http2.connect('https://…')`는 되지 않는다(추론). 커널 안의 TLS 위 HTTP/2는 실제 `tls_wrap`으로 된다(아래).
  - **커널 밖으로 나가는 연결에서 `tls_wrap`은 TLS를 하지 않는다.** 클라이언트 `TLSWrap`이 TCP 핸들 위로 평문을 보내고, 맨 앞에 서버 이름을 담은 한 줄(`\0TLS <이름>\n`)을 붙인다. 핸드셰이크는 곧바로 끝나고 `authorized`는 참이다. 피어 인증서는 서버 이름만 담고 발급자에 "인증서가 아니며 브라우저가 서버를 검증했다"고 적는다. 실제 CA를 사칭하지 않는다. `getProtocol()`은 `TLSv1.3`, 암호군은 `BROWSER_FETCH_BRIDGE`, ALPN은 요청에 `http/1.1`이 있을 때만 `http/1.1`이다. 이 다리로 가는 연결의 클라이언트 인증서는 `ERR_NODE_LAYER_TLS_NOT_BRIDGED`로 실패한다. 게스트의 `ca` 옵션과 루트 인증서는 쓰이지 않는다. 신뢰는 브라우저의 것이다.
  - **커널 안의 연결은 실제 TLS다(vk/crypto-x509).** 규칙은 한 곳(`src/tls-bridge.ts`의 `tlsModeFor`)에 있다. 클라이언트의 상대가 커널 안이면, 곧 루프백(`127.0.0.0/8`, `::1`, 그 IPv4 매핑 주소. 커널이 안에 두는 주소는 이것뿐이다)이거나 Unix 소켓이면 실제 TLS이고, 그 밖의 주소는 다리다. 서버는 늘 실제 TLS다. 게스트는 루프백과 Unix 소켓에만 묶을 수 있기 때문이다. 결정은 클라이언트가 연결된 뒤 처음 쓰거나 읽거나 `start()`할 때 한다. 그래서 바깥으로 나가는 바이트는 여전히 중계와 그 정책만 지난다.
  - **실제 TLS는 Node의 것이다.** `TLSWrap`은 `src/crypto/crypto_tls.cc`의 상태 기계(Cycle, ClearIn, ClearOut, EncOut, DoWrite, ClientHello 파서)를 그대로 옮긴 `StreamBase`이고, OpenSSL(`native/tls.cc`)이 두 메모리 BIO 사이에서 핸드셰이크를 한다. OpenSSL의 콜백(핸드셰이크, 새 세션, 인증서 콜백, ALPN 선택, SNI, OCSP, PSK, keylog, 티켓 키)은 wasm의 `tls` 가져오기로 바인딩에 온다. 인증서 검증은 Node의 기본값 그대로다(검증하고, `rejectUnauthorized`를 따른다). 무작위 값은 커널의 `getrandom`이 채운 OpenSSL DRBG에서 온다. 호스트 Node(서버와 클라이언트 양쪽), curl의 Apple SecureTransport(TLS 1.2)와 LibreSSL(TLS 1.3)과 맞물려 동작했다(확인). Node의 `test-tls-*` 표본은 실행한 68개 중 63개가 통과하고 3개는 스스로 건너뛴다. `test-https-*`는 36개 중 35개가 통과한다. 남은 실패는 닫힘 콜백이 `setImmediate`보다 먼저 도는 루프 순서, `NODE_DEBUG_NATIVE` 출력, DNS다(확인).
  - **미리보기도 HTTPS 서버에 닿는다.** 평문 요청에 아무 응답 없이 닫는 포트는 한 번 TLS로 다시 시도하고, 그 뒤로 TLS로 말한다(`net/tls-client.ts`, 게스트와 같은 OpenSSL). 이 연결은 인증서를 검증하지 않는다. 연결이 탭 안(서비스 워커, 커널 워커, 게스트 소켓)에서만 오가서 그 사이에 설 수 있는 네트워크가 없고, 게스트 자신의 인증서를 보증할 수 있는 것은 게스트 밖에 없기 때문이다. 이 레이어에서 검증을 끄는 곳은 여기뿐이다. 서비스 워커는 `tlsModule`로 `node-native.wasm`을 받아야 하는데, 제품의 미리보기 출처는 아직 그 파일을 내주지 않는다.
  - **DNS는 합성 주소다.** 실행기 공유 데이터에 `network: "bridge"`가 있으면 DNS가 필요한 이름이 `198.18.0.0/15`와 `fd6e:7572:6974:6f00::/64`의 주소를 받는다(이름의 FNV-1a 해시). 중계는 주소가 아니라 TLS 서버 이름이나 `Host` 헤더로 길을 찾으므로 표가 필요 없다. 역조회는 프로세스마다 최근 4096개를 기억한다. 공유 데이터가 없으면 지금처럼 오프라인으로 답한다.
  - **중계는 커널 워커의 `FetchRelay`다.** llhttp(`node-native.wasm`)로 요청을 읽고, CORS 안전 목록의 헤더(`accept`, `accept-language`, `content-language`, 단순 `content-type`, `range`)만 보낸다. `user-agent`, `npm-*`, `pacote-*`, `if-none-match`는 사전 요청을 부르므로, `authorization`과 쿠키는 자격 증명이므로 뗀다. `credentials: "omit"`, `referrerPolicy: "no-referrer"`, `cache: "no-store"`, 리디렉션은 브라우저가 따라간다. 최종 URL이 정책에 맞지 않으면 응답을 넘기지 않고 403으로 답한다. 리디렉션된 요청 자체는 이미 나간 뒤다. 응답은 청크로 다시 묶고 `content-encoding`, `content-length`를 뗀다. 레지스트리의 타르볼은 `content-encoding` 없이 오므로 무결성 검사는 그대로 맞는다. 인코딩을 붙여 보내는 서버의 압축 파일은 풀린 채 도착해 무결성이 깨진다. 요청 본문은 32 MiB까지 모아 보낸다. Chrome은 HTTP/1.1 서버로의 스트리밍 업로드를 하지 못한다.
  - **정책은 임베더가 정한다.** `KernelWorkerClient.boot`에 `network: { native, policy }`를 주지 않으면 중계가 없다. 기본 정책은 `registry.npmjs.org`(`GET`, `HEAD`)와 Google Fonts다. Google Fonts는 호스트 규칙(`HostRule`)으로 좁힌다. `fonts.googleapis.com`은 `/css2` 경로, `fonts.gstatic.com`은 `/s/` 아래 경로만, 둘 다 https 443 포트의 `GET`만 허용한다. 규칙의 호스트는 적힌 그대로(소문자, 끝 점 없음) 맞아야 한다. create-next-app 템플릿의 `next/font/google`이 개발 서버와 빌드에서 이 둘을 받기 때문이다(`GOOGLE_FONTS`). 사용자의 브라우저가 Google에 연결하므로 끄려면 `policy: { allow: ["registry.npmjs.org"] }`를 준다(`KernelWorkbench.open`의 `policy`도 같다). 요청 대상에 사용자 이름이나 비밀번호가 있으면 400으로 거부한다. 페이지의 사이트(호스트의 마지막 두 레이블)와 루프백, 사설망, 링크 로컬, `*.localhost`는 허용 목록에 있어도 거부한다(`allowPrivateNetwork`로만 연다). CORS가 없는 호스트는 `serverRelay`(대상 URL을 붙이는 끝점)로 보낼 수 있다. 거부와 실패는 이유를 담은 JSON 본문과 403, 502, 504로 답하고 `onNetEvent`로 페이지에 알린다.
  - **npm의 자리.** 프로세스가 `user`로 돌아 `/usr`에 쓸 수 없으므로 npm은 `~/.local/lib/node_modules/npm`에 풀고 `~/.local/bin`에 `npm`, `npx` 링크를 둔다. npm의 내장 설정 파일(`npm/npmrc`)이 `prefix=~/.local`, `audit=false`, `update-notifier=false`를 정한다. 제품은 `PATH` 앞에 `~/.local/bin`을 넣어야 한다.
- **레지스트리의 CDN은 `Origin` 값으로 캐시를 나눈다.** 처음 보는 출처의 요청은 캐시를 놓쳐 응답이 약 250~300 ms 걸린다. 같은 출처의 두 번째 요청부터는 약 17~50 ms다(확인, curl과 Chrome의 `cf-cache-status`). npm의 의존성 해석은 요청을 차례로 하므로, 새 출처에서 Vite React 설치가 23.4초, 같은 출처에서 다시 하면 4.8초였다. 제품의 출처가 고정이면 인기 패키지는 데워진 캐시를 쓴다(추론).
- **이 길의 위험.** 레지스트리의 CORS 동작은 공개된 약속이 아니다. 악성 패키지는 허용된 호스트(기본은 레지스트리와 Google Fonts의 허용 경로)에 아무 경로와 쿼리로 `GET`을 보낼 수 있다. 그 로그로 프로젝트 파일을 흘릴 수 있다. 허용 목록에 이름을 더하면 그 이름이 사설 주소로 풀려도 브라우저가 연결한다(DNS 재바인딩). 중계는 이름만 본다.
- **루프백 주소는 반드시 커널 소켓으로 간다.**

### 9.2 미리보기

지금의 경로는 서비스 워커, 메인 스레드, `PreviewRelay`, `workflow.preview()` 함수 호출이다(확인). 마지막 단계만 바꾼다.

1. 서비스 워커가 `/__preview/*` 요청을 가로채 메인 스레드로 보낸다. 지금과 같다.
2. 메인 스레드의 SDK가 그 포트의 리스너가 실제로 묶인 주소로 `connect`한다. Vite는 `localhost`에 묶고 Node는 이를 `::1`로 풀 수 있으므로(검토 에이전트의 추론) `127.0.0.1`로 고정하지 않는다. 커널이 리스너의 주소를 알고 있고, `listen` 때 포트 준비 이벤트를 낸다.
   - 리스너는 와일드카드(`0.0.0.0`, `::`)에도 묶인다. 포트 이벤트는 묶인 주소를 그대로 알린다. `IPV6_V6ONLY` 없는 `::`는 IPv4 목적지도 받는다.
   - 연결은 게스트의 `connect`가 아니라 `Kernel::net_accept(dest, peer)`다. 커널이 `dest`에 맞는 리스너를 Linux의 바인딩 규칙대로 골라 새 연결을 백로그에 넣는다. 리스너가 없으면 `ECONNREFUSED`, 백로그가 차면 `EAGAIN`이다. 바이트는 바깥 중계와 같은 `net_give`, `net_take`, `NetClosed`로 옮긴다(확인, `crates/system-core/tests/net.rs`).
3. HTTP 요청 바이트를 소켓에 쓰고, 응답을 다 읽지 않고 `ReadableStream`으로 흘려 `Response`를 만든다.

격리 출처 체계(`r-...-p<port>` 호스트 이름과 서명)는 그대로 쓴다(확인, `apps/web/src/runtime/preview-origin-contract.ts`).

서비스 워커는 WebSocket을 가로챌 수 없다. Vite의 HMR은 WebSocket을 쓴다. 미리보기 페이지에 `WebSocket`을 감싸는 스크립트를 넣어 `MessagePort`로 커널 소켓에 연결한다. 미리보기 출처에는 이미 주입되는 스크립트가 있다(확인, `apps/web/public/runtime-preview/bootstrap.js`와 `hmr.js`). 다만 지금의 `hmr.js`는 서비스 워커 메시지를 듣는 방식이고 `WebSocket`을 감싸지 않는다(검토 에이전트의 보고). 감싸는 부분은 새로 만든다.

#### 구현한 경로 (vk/preview)

위 1단계의 "메인 스레드로 보낸다"는 바뀌었다. 서비스 워커가 커널 워커와 직접 말한다. 메인 스레드는 포트를 한 번 건네줄 뿐이다.

- **전송.** 커널 워커의 `net` 명령이 제어용 `MessagePort`를 받는다(`packages/browser-host/src/net/inbound.ts`). 연결마다 `MessagePort`를 하나 따로 쓰고 바이트는 옮겨지는 `ArrayBuffer`로 간다. 흐름 제어는 바이트 단위 신용이다. 읽는 쪽은 4 MiB를, 커널 워커는 중계 버퍼와 같은 256 KiB를 내준다. 읽지 않는 쪽은 게스트의 `write`를 멈추고, 읽지 않는 게스트는 올리는 쪽을 멈춘다(확인, `pnpm test:node-layer-net`의 `inbound.test.ts`). 공유 링 버퍼는 택하지 않았다. 서비스 워커는 커널 워커와 같은 에이전트 클러스터에 있지 않다(추론). 또 이 방식은 작은 응답에서 호스트 Chrome이 호스트 Node를 부를 때와 차이가 측정되지 않았다(`pnpm bench:preview-chrome`).
- **HTTP.** 서비스 워커가 HTTP/1.1을 직접 쓴다(`net/http1.ts`, `net/guest-http.ts`). 응답 문법만 해석하므로 1.4 MB인 `node-native.wasm`의 llhttp를 서비스 워커에 싣지 않았다. 포트마다 유휴 연결을 16개까지 재사용한다. 게스트가 본 `Host`는 `localhost:<port>`다. 안전하지 않은 메서드에는 `Origin: http://localhost:<port>`를 붙인다. 서비스 워커에는 `Origin`이 보이지 않기 때문이다. `Location`이 `localhost:<port>`를 가리키면 미리보기 출처로 되돌린다. `accept-encoding`은 뗀다.
- **쿠키.** 서비스 워커는 요청의 `Cookie`를 읽지 못하고, 자기가 만든 응답의 `Set-Cookie`는 브라우저가 저장하지 않는다. 그래서 미리보기 출처마다 서비스 워커가 쿠키 통을 둔다(`preview/cookie-jar.ts`). 게스트 응답의 `Set-Cookie`를 저장하고 브라우저에는 넘기지 않으며, 게스트로 보내는 요청마다 `Cookie`를 쓴다. 규칙은 Chrome이 `http://localhost`에 적용하는 RFC 6265bis다. `Domain`은 게스트가 본 호스트 `localhost`여야 하고 그래도 호스트 전용이다. 다른 값이면 버린다. `Path`의 기본값은 요청의 디렉터리, `Max-Age`가 `Expires`보다 앞서고, 수명은 400일까지다. `Secure`는 받고 보낸다. `SameSite=None`은 `Secure`가 있어야 하고, 다른 사이트의 문서가 시작한 요청에는 `Strict`를 싣지 않으며 `Lax`는 GET 내비게이션에만 싣는다. `__Secure-`, `__Host-` 접두어를 지킨다. 페이지 스크립트에는 `HttpOnly`가 아닌 쿠키만 보인다. 문서마다 넣는 고전 스크립트(`/__vk_preview/cookie.js`, 서비스 워커가 그 순간의 쿠키를 담아 답한다)가 `document.cookie`를 이 통의 사본으로 바꾼다. 페이지의 `fetch`와 XHR 응답은 사본을 새로 실어 오고(응답 헤더 `x-vk-preview-cookies`), 페이지가 쓴 쿠키는 메시지로 가고 다음 같은 출처 요청에도 실린다. Chrome은 동기 XHR을 서비스 워커로 보내지 않으므로(확인) 동기 조회는 쓰지 않았다. 통은 미리보기 출처의 IndexedDB에 있어 서비스 워커가 다시 시작되어도 남는다(확인). 수명은 만료 시각이나 그 출처 저장소가 지워질 때까지이고, 세션 쿠키도 브라우저를 닫는다고 지워지지 않는다. 격리: 통은 미리보기 출처(프로젝트와 포트마다 서명된 이름)마다 따로이고, 브라우저의 쿠키 통은 쓰지 않는다. 그래서 다른 포트나 프로젝트의 쿠키가 섞이지 않고, 게스트의 쿠키는 앱 출처에도 미리보기 출처의 네트워크 요청에도 실리지 않는다. 앱의 쿠키는 다른 사이트의 것이고 서비스 워커가 요청의 `Cookie`를 볼 수 없으므로 게스트에 닿지 않는다(확인, `pnpm test:preview-chrome`).
- **WebSocket.** 미리보기 문서에 넣는 `preview/client.ts`가 `WebSocket`을 바꾼다. 미리보기 출처나 `localhost:<port>`를 향한 소켓만 커널로 보내고 나머지는 원래 `WebSocket`이 연다(`net/guest-websocket.ts`). `pagehide`에서 브라우저처럼 1001로 닫는다. 닫지 않으면 다시 연 페이지의 오류를 Vite가 죽은 클라이언트로 보낸다(확인, 오버레이 테스트). 미리보기가 만든 워커 안의 소켓은 덮지 못한다.
- **출처.** 포트마다 출처가 따로 있다. 실험실은 `p<port>.preview.localhost`, 제품은 `r-<서명>-p<port>`를 쓴다. 둘 다 `previewPortOf`가 읽는다. 커널 포트는 앱의 `servePreviewFrames`만 내주며, 받아들인 미리보기 출처에만 준다.
- **수명.** 리스너가 없거나 답하기 전에 닫히면(Vite는 시작할 때 포트를 열었다 닫는다) 내비게이션은 "port N에서 듣는 서버가 없다" 페이지가 된다. 그 페이지는 포트 이벤트가 오면 다시 읽는다. 서비스 워커가 다시 시작되면 문서에 포트를 다시 요청한다. 문서가 없으면 연결 페이지가 포트를 건넨 뒤 다시 읽는다.
- **측정** (Chrome, 6라운드 교대, 중앙값과 범위). 작은 응답의 초당 요청은 동시 1개에서 미리보기 1853(1704–2560), 호스트 2078(1743–2852)이다. 동시 16개에서는 7439(5796–8566)와 7071(5804–7367)이다. 100 MB 내려받기는 미리보기 182 ms(132–225), 게스트끼리 73 ms, 호스트 36 ms다. React 개발 페이지 첫 로드는 391 ms(369–887)와 74 ms이고, 다시 읽기는 112 ms와 29 ms다. HMR은 15 ms(8–26)와 130 ms다.

## 10. 스냅샷

커널 상태 중 파일 시스템만 스냅샷 대상이다. 실행 중인 프로세스는 JS 힙을 저장할 수 없으므로 대상이 아니다.

지금의 `FsSnapshot`은 메모리 구조체이고 바이트 형식이 없다(확인, `fs/snapshot.rs`). 저장소 백엔드의 저널과 팩이 곧 영속 형식이 되므로 별도의 스냅샷 형식은 만들지 않는다. "스냅샷을 뜬다"는 저널을 커밋하고 그 위치를 기록하는 것이다. 환경 복제는 팩과 저널을 복사하는 것이다.

## 11. 검증

### 11.1 실제 Linux와 대조한다

`system-core`는 외부 의존이 없는 순수 Rust다(확인). 그래서 네이티브로 빌드해 같은 시스템 콜 열을 실제 Linux와 비교할 수 있다.

```rust
pub struct Script { steps: Vec<Step> }
pub struct Step { task: TaskLabel, call: RawCall, expect: Expect }   // 번호와 원시 인자. 가상 커널 쪽은 해석기를 거친다
pub enum Expect { Same, Ignore, Normalize(Normalizer) }   // inode 번호, 시간은 정규화
```

- **가상 커널 쪽 실행기.** `Kernel`을 직접 불러 결과 열을 낸다.
- **Linux 쪽 실행기.** 같은 스크립트를 실제 시스템 콜로 실행하는 작은 Rust 프로그램이다. Linux CI 러너의 임시 디렉터리에서 돈다.
- **비교.** 두 결과 열의 반환값, 오류 번호, 읽은 바이트를 대조한다.

스크립트는 손으로 쓴 것과 무작위 생성한 것을 함께 쓴다. 차이가 나면 그 스크립트가 회귀 테스트가 된다.

대조가 거짓 확신을 주지 않도록 다섯 가지를 지킨다.

- **aarch64 러너에서 돌린다.** `epoll_event`와 `stat`의 배치, 시스템 콜 번호가 x86-64와 다르다. Linux 쪽 실행기는 arm64 러너에서 돌리고, 비교는 바이트가 아니라 해석한 필드로 한다.
- **멈추는 단계를 표현한다.** `Step`에 "이 호출은 N번째 단계가 끝날 때까지 돌아오지 않는다"는 기대를 둔다. Linux 쪽 실행기는 태스크마다 스레드나 프로세스를 띄운다. 이것이 없으면 파이프, `epoll`, `wait4`의 대조를 할 수 없다.
- **root가 아닌 사용자로 돌린다.** root는 권한 검사를 건너뛰어 `EACCES` 경우가 검사 없이 통과한다. 기준 기기의 보안 모듈도 결과를 바꾼다. SELinux가 켜진 VM에서 `faccessat2`의 한 조합이 달랐다(구현에서 실측).
- **기준 파일 시스템은 tmpfs다.** 메모리 파일 시스템과 가장 가깝다. 파일 시스템마다 다른 값은 정규화한다. `getdents64`의 순서와 `d_off`, `st_blocks`, 접근 시간, 구멍이 있는 파일의 `SEEK_DATA`다. 비어 있지 않은 디렉터리로의 `rename`은 tmpfs가 `ENOTEMPTY`, overlayfs가 `EEXIST`를 돌려주므로 둘을 같게 본다(구현에서 실측).
- **기준 환경을 고정한다.** 사용자 1000:1000과 보조 그룹 없음, tmpfs 위의 작업 디렉터리, 기본값의 `net.core.{r,w}mem_{default,max}`(212992)와 `net.unix.max_dgram_qlen`(10)이다. Linux 쪽 실행기는 이 중 하나라도 다르면 대조를 거부한다. 개발자와 CI가 같은 `crates/system-conformance/reference.sh`로 고정된 컨테이너 안에서 돌린다. GitHub arm64 러너에서 컨테이너 없이 돌리면 ext4, 다른 uid, 보조 그룹, 늘린 소켓 버퍼 때문에 120곳이 어긋났다(2026-12-12, 실측). `net.core` 값은 네트워크 네임스페이스가 호스트 값을 그대로 보여 주므로 CI가 호스트에서 되돌린다. `CLOCK_REALTIME_ALARM`의 `clock_nanosleep`은 깨울 수 있는 RTC가 없는 기기에서 `EOPNOTSUPP`가 되므로 대조하지 않는다.
- **덮지 못하는 범위를 적어 둔다.** 전송, 시간, 워커 간 경쟁, JS 실행기는 이 대조의 밖이다. 11.2절이 맡는다.

이 장치가 "Linux처럼 동작한다"를 사람의 주장에서 CI의 결과로 바꾼다. 새 시스템 콜은 대조 스크립트와 함께 들어온다.

### 11.2 실제 도구로 확인한다

- **G1 기준.** 브라우저에서 실제 `npm install`과 `vite`를 돌려 페이지가 뜨고 파일 수정이 반영되는지를 Playwright로 확인한다.
- **속도.** unkernel 벤치마크의 항목(설치, 기동, 수정 반영, 빌드)을 같은 프로젝트로 재서 나란히 둔다.
- **Node 자체 테스트.** Node 저장소의 `fs`, `net`, `child_process`, `stream` 테스트를 돌려 통과율을 추적한다.

### 11.3 구현 상태표

5.2절의 표에서 "구현됨, `ENOSYS`, 계획 없음"을 생성한다. 실행 중 `ENOSYS`가 나면 커널이 번호와 호출 횟수를 기록한다. 다음에 무엇을 구현할지를 이 기록으로 정한다.

## 12. 모듈 지도

크레이트 이름은 바꾸지 않는다. 자산 이름과 해시 검사가 지금 이름에 묶여 있다(확인, `tooling/checks/check-system-wasm-terminal.ts`).

```
crates/system-core/src/
  lib.rs            Kernel, Syscall 진입점 하나
  abi/              표에서 생성. 번호, Errno, 구조체 배치
  syscall/          처리기. 영역별 파일
  task/             Process, Task, 시그널, wait
  file/             FdTable, OpenFile, FileKind
  vfs/              경로 해석, 마운트, inode. watch.rs는 inotify 표시와 호스트 구독
  fs/               memfs, packfs, devfs, procfs
  io/               pipe, pty (지금 것을 유지하고 termios를 Linux 배치로), epoll, eventfd
  socket/           Unix, TCP, UDP 소켓, 주소와 포트 표, 중계 연결
  wait.rs           WaitKey, WaitQueues
  time.rs           타이머
  host.rs           Host, Storage 트레이트
crates/system-wasm/src/
  lib.rs            내보내기, 채널에서 Syscall 해석, host 가져오기
crates/system-conformance/
  script, 가상 커널 실행기, Linux 실행기, 비교기

packages/protocol/          프레임, 채널, 생성된 sys.* (동기와 비동기)
packages/workers/
  kernel-worker.ts          system-worker.ts를 대체
  process-worker.ts         실행기 부트스트랩으로 축소
packages/browser-host/      커널 호스트. OPFS 저장소, 프로세스 워커 생성
packages/node-runtime/      Node 계층. OS 상태를 갖지 않음
packages/sdk/               비동기 클라이언트 위의 공개 API
```

`system-core`의 공개 진입점은 `Kernel::new(host)`, `Kernel::submit(task, slot, frame)`, `Kernel::completions()`, `Kernel::tick()`, `Kernel::cancel(task, slot)`, `Kernel::interrupt(task)`다. 초안의 `syscall(task, Syscall)`은 `submit`으로 바뀌었다. 재운 호출이 깨어날 때 다시 해석할 수 있도록 프레임을 소유해야 하기 때문이다. 내부 모듈은 `pub(crate)`로 두어 밖에서 가져올 수 없게 한다.

## 13. 단계

각 단계는 검증할 수 있는 상태로 끝난다. 앞 단계가 통과하기 전에 다음으로 넘어가지 않는다. 옛 경로는 호출자를 옮긴 같은 단계에서 지운다.

### 단계 0. 실험

갈림길을 실행해서 정한다. P1, P2, P3, P4, P6은 끝났고 결과는 해당 절에 반영했다.

| 실험 | 결과 | 반영된 곳 |
|---|---|---|
| P1 | 구조 유지. 초인종 방식 변경, `nuriteo_readfile` 추가 | 7.1, 7.2 |
| P2 | 통과. 팩 쓰기 0.19초 | 6.4 |
| P3 | Node의 `lib/` 채택. npm은 TLS 소켓을 요구 | 8.5, 9.1 |
| P4 | 채택. Vite의 그래프가 네이티브로 연결됨 | 8.5 |
| P6 | `process.arch`는 `wasm32`. 패키지 대체표 필요 | 5.1, 8.6 |
| P7 | 통과. 실제 npm이 중계 없이 설치를 끝냄 | 9.1 |
| P5 | 같은 구조의 제품에서 개발 루프가 네이티브의 1~2배 | 아래 표 |

실험은 모두 끝났다. P5는 이 구조의 현실적인 상한을 준다. WebContainers를 같은 기기의 Chrome에서 같은 프로젝트로 쟀다(에이전트 실행, 항목당 3회 중앙값, 매번 새 프로필).

| 항목 | WebContainers | unkernel (CPU 4개) | 호스트 네이티브 |
|---|---|---|---|
| Next dev 기동 | 2.8초 | 34초 | 2.6초 |
| Next 첫 페이지 | 2.4초 | 44초 | 1.3초 |
| Next 수정 반영 | 0.21초 | 2.4초 | 0.16초 |
| `next build` | 27초 | 239초 | 7.1초 |
| Vite dev 기동 | 3.9초 | 9.6초 | 0.76초 |
| Vite 빌드 | 1.7초 | 9.4초 | 0.51초 |

- **빌드의 한계는 파일 시스템이다.** `next build` 27초 중 16초가 파일 9,283개를 한 스레드로 훑는 단계였다. 작은 파일 다수를 다루는 속도가 이 구조의 다음 병목이다.
- **설치 속도는 비교할 수 없다.** WebContainers의 설치 3.1초는 실제 npm이 아니라 서버가 미리 묶어 둔 패키지를 내려받는 시간이다. 브라우저 안에서 실제 npm이 걸리는 시간은 아직 재지 않았다.
- **메모리는 더 쓴다.** 브라우저 전체가 Next에서 4.5 GiB, Vite에서 3.6 GiB였다. unkernel은 2.6 GiB와 1.8 GiB였다.
- **Turbopack은 동작하지 않는다.** wasm 바인딩이 지원하지 않는다.
- **`x64`로 보고하는 대가.** WebContainers는 Rolldown의 wasm 판을 실행 중에 내려받고, 그 시간이 Vite 기동에 들어 있다. 5.1절의 `wasm32` 보고는 이를 설치 시점으로 옮긴다.

### 단계 1a. 네이티브에서 도는 커널의 뼈대

브라우저를 건드리지 않는다. 제품은 그대로 동작한다.

- 시스템 콜 표와 생성기, `Syscall` 해석, `Kernel` 진입점 세 개
- 한 겹 디스크립터 표, Linux 의미의 VFS와 memfs, `/dev`와 `/proc`의 최소 집합
- 대조 테스트 장치와 Linux 실행기, arm64 CI 작업
- 18절의 명세 항목 확정

통과 기준: 파일 시스템 콜 집합의 대조 테스트가 Linux와 일치한다. `cargo test --workspace`가 통과한다. `pnpm build:wasm`의 결과 바이트가 작업 전과 같다.

진행 상태: 단계 1a가 끝났고 통과 기준을 확인했다(2026-12-10). arm64 Linux 컨테이너에서 손으로 쓴 스크립트 39개와 무작위 스크립트 300개가 일치했고, `cargo test --workspace`가 521개 통과했으며, wasm 바이트가 작업 전과 같다. 시스템 콜 60개와 `nuriteo_readfile`이 구현돼 있다. 마운트 표, `/dev`, `/proc`, `/etc`의 기본 파일이 있다. 일부러 심은 버그 다섯 개를 테스트가 모두 잡았다(에이전트 실행).

1a에서 정한 값은 다음과 같다. 모든 프로세스는 uid와 gid 1000, umask 022다. `uname`은 `Linux`, `nuriteo`, `6.12.0-nuriteo`, `wasm32`를 보고한다. `RLIMIT_NOFILE`은 1024와 4096이다. `/dev`의 `tty`, `ptmx`, `pts`는 PTY를 옮기는 단계 1b와 2에서 넣는다. 프로젝트 디렉터리 `/workspace`는 uid 1000 소유로 미리 만든다(1b에서 추가).

새 커널 코드는 `system-core`의 `kernel` 기능 플래그 뒤에 있다. 쓰이지 않는 모듈을 더하는 것만으로 디버그 wasm의 바이트가 달라졌기 때문이다(구현에서 실측). 단계 1b에서 `system-wasm`이 `Kernel`을 쓰게 되면 플래그를 지운다. 저장소에 있는 wasm 산출물은 이 작업 전부터 소스와 어긋나 있어 `pnpm check:system-wasm-terminal`이 실패한다(구현에서 실측). 별도로 갱신해야 한다.

### 단계 1b. 커널 워커와 채널

- 커널 워커, 슬롯 두 개짜리 채널, 동기와 비동기 클라이언트, 커널 충돌 처리
- PTY 호출자를 커널 워커로 이전
- 지금의 `fs` 바인딩(`packages/node-runtime/src/bindings/fs.ts`)을 새 시스템 콜 위의 얇은 덧댐으로 유지한다. 출시된 Node 계층이 이 바인딩으로 `fs`를 만든다(확인, `packages/node-runtime/src/bootstrap.ts`). 여기서 지우면 단계 3의 일을 앞당기게 된다.
- 삭제: 시스템 워커의 JS 파일 시스템, 프로세스 워커별 커널 인스턴스

통과 기준: 브라우저에서 터미널이 전과 같이 동작한다. 메인 스레드와 워커가 같은 파일을 읽는다. 커널을 강제로 죽이면 걸려 있던 호출이 `EIO`로 끝난다. P1의 전송 수치가 Chrome에서 재현된다.

### 단계 1b 통합. 커널을 wasm으로 올려 전송 계층과 잇는다

- `system-wasm`이 `Kernel`을 내보낸다. `handle`은 프레임을 복사해 `submit`을 부르고, 매 호출과 매 `tick` 뒤에 `completions()`를 비워 `complete`로 넘긴다
- 커널 워커가 wasm과 `KernelServer`를 함께 돌린다
- 프레임 상수와 `sys.*` 클라이언트를 표에서 생성한다. 손으로 옮긴 상수를 지운다
- TypeScript와 Rust의 프레임 바이트를 서로 대조한다

통과 기준: 클라이언트 워커 둘이 실제 커널에 파일을 쓰고 읽고 파이프로 데이터를 주고받는 것이 Node와 Chrome에서 통과한다. 커널 처리기의 호출당 시간을 잰다. 아직 제품에 연결하지 않는다.

### 단계 2a. 대기와 파이프 (끝남)

재운 호출을 (태스크, 슬롯)별로 보관하고 키나 기한으로 깨운다. `pipe2`, `ppoll`, `epoll`, `eventfd2`, `nanosleep`이 있다. 시스템 콜 69개다. 손으로 쓴 스크립트 55개와 무작위 300개가 arm64 Linux와 일치했고 `cargo test --workspace`가 552개 통과했다(2026-12-10 확인). 멈추는 단계의 대조는 양쪽에서 태스크를 스레드로 돌리고, Linux 쪽은 유예 시간을 두어 "아직 멈춰 있음"을 확인한다. `timerfd`와 `pselect6`은 넣지 않았다. libuv가 쓰지 않는다.

### 단계 2b. 프로세스, 시그널, PTY

- `nuriteo_spawn`, `exit_group`, `wait4`, `kill`, 시그널 설정과 마스크, 프로세스 그룹과 세션, 좀비와 고아 처리
- PTY를 새 커널의 파일 종류로 옮긴다. Linux 배치의 `termios`와 TTY `ioctl`, 작업 제어, `/dev/ptmx`와 `/dev/pts`
- `socketpair`는 단계 4에 둔다

통과 기준: 해당 시스템 콜의 대조 테스트가 통과한다. 자식의 종료 코드를 부모가 받는다. 포그라운드 그룹이 `SIGINT`를 받는다.

### 단계 2c. 브라우저에서 프로세스를 워커로

- 프로세스당 워커와 실행기 부트스트랩, 내장 `sh`와 `env`
- 터미널을 커널 워커의 PTY로 이전. 여기서 제품 경로가 처음 바뀐다
- 삭제: 시스템 워커의 JS 파일 시스템, 프로세스 워커별 커널 인스턴스. wasm 산출물 갱신

통과 기준: 브라우저에서 터미널이 전과 같이 동작한다. `a | b`가 두 워커에서 파이프로 연결되어 동작한다. Ctrl+C가 포그라운드 그룹을 끝낸다. 커널을 강제로 죽이면 걸려 있던 호출이 `EIO`로 끝난다.

#### 제품 연결 (구현, 스위치 뒤)

- **스위치.** `NURITEO_VIRTUAL_KERNEL=1`을 빌드와 실행에 함께 준다. 빌드는 `public/kernel-runtime/<revision>/`을 만들고(`apps/web/tooling/build-kernel-runtime-assets.ts`, `--check`), Studio 페이지가 같은 값을 읽어 터미널을 커널로 바꾼다. 기본은 꺼짐이고, 꺼져 있으면 브라우저가 받는 런타임 자산이 바뀌지 않는다.
- **조각.** `KernelWorkbench`(`packages/browser-host/src/kernel/workbench.ts`)가 커널 워커, OPFS 저장소, 모듈 서비스, 파일 접근, 재귀 감시, PTY 셸을 묶는다. `StudioKernel`(`apps/web/src/runtime/kernel/studio-kernel.ts`)이 Studio 작업 공간과 커널 `/workspace`를 맞춘다.
- **파일 동기화.** 서로 다른 두 저장소를 쓰는 쪽은 하나다. 열 때 마지막 서버 기준(`/home/user/.local/state/nuriteo/studio-baseline.json`)으로 세 방향 비교를 하고, 둘 다 바뀐 경로는 커널 쪽을 남기고 알린다. 이후 편집기 쪽은 작업 공간 판 번호를 250 ms마다 보고 커널에 쓰고, Enter 직전에도 비운다. 커널 쪽은 inotify로 받아 120 ms 모은 뒤 작업 공간에 쓴다. `node_modules`와 `.git`은 커널에만 있다. 작업 공간이 담지 못하는 파일(이진, 1 MiB 초과, 파일 256개 또는 8 MiB 초과)은 커널에만 남고 알린다.
- **서비스 워커.** 모듈 서비스 워커는 프로세스 워커 URL(`...process-worker.js?project=<id>`)을 범위로 등록한다. 앱의 `/` 범위 서비스 워커(미리보기)를 바꾸지 않고, 프로젝트마다 범위가 달라 다른 탭의 게스트에게 파일을 주지 않는다.
- **안전하지 않았다(바뀜).** 아래 "샌드박스 출처"가 이 상태를 닫았다. 바꾸기 전에는 게스트 워커가 앱과 같은 출처, 같은 렌더러 프로세스에서 돌았다. 지금 막는 것은 두 겹이다. 프로세스 워커의 CSP가 연결을 막고 스크립트를 모듈 서비스 경로로 묶는다. Node 계층이 워커의 웹 API(OPFS, IndexedDB, Cache Storage)를 감춘다. 시험에서 XHR, `fetch`, 프로토타입으로 찾은 OPFS와 IndexedDB와 Cache Storage, 앱 스크립트 가져오기가 모두 거부되었고 BroadcastChannel은 앱 탭에 닿지 않았다(확인, `kernel-terminal-browser.test.ts`). 그러나 Node 계층은 샌드박스로 만든 것이 아니고, 같은 프로세스의 코드는 시간 부채널로 앱의 메모리를 읽을 수 있다(추론). 별도 샌드박스 출처가 필요하다. 바깥 연결 중계가 생기면 앱 출처로 가는 요청과 쿠키를 막아야 한다.
- **미리보기 자리.** 커널 포트로 미리보기를 붙이는 일은 `vk/preview`가 한다. 붙일 자리는 `StudioKernel.workbench`(커널 클라이언트)와 Studio의 `startPreview`다.

#### 샌드박스 출처 (설계, vk/sandbox)

위의 "안전하지 않다"를 닫는다. 커널 전체를 앱과 다른 사이트의 출처로 옮긴다. 같은 출처 호스팅은 지운다. 스위치는 그대로 `NURITEO_VIRTUAL_KERNEL=1`이다.

**배치.**

| 조각 | 도는 곳 | 이유 |
|---|---|---|
| Studio, 편집기, 작업 공간, `StudioKernel`의 동기화 | 앱 출처의 페이지 | 세션 쿠키와 API를 쓰는 쪽은 여기뿐이다 |
| 커널 워커, 프로세스 워커, 모듈 서비스 워커와 도우미, OPFS 저장소 | 런타임 출처의 보이지 않는 iframe | 게스트 코드가 닿는 모든 것을 앱과 다른 사이트에 둔다 |
| 미리보기 문서와 미리보기 서비스 워커 | 포트마다 서명된 미리보기 출처의 iframe | 게스트가 만든 페이지는 그 포트 하나만 본다 |

**런타임 출처.** `k-<42자 base32>.<NURITEO_RUNTIME_BASE_DOMAIN>`이다. 사용자와 프로젝트마다 하나이고 바뀌지 않는다. 바뀌면 OPFS에 저장한 파일을 잃기 때문이다. 그래서 미리보기 바인딩처럼 만료나 난수를 이름에 넣지 않는다.

- **이름.** `id`는 HMAC-SHA256(키, `nuriteo/kernel-runtime/v1\0` ‖ 사용자 ID ‖ `\0` ‖ 프로젝트 ID)의 앞 16바이트다. `mac`은 HMAC-SHA256(키, `nuriteo/kernel-runtime-host/v1\0` ‖ `id`)의 앞 10바이트다. 이름표는 `k-` ‖ base32(`id` ‖ `mac`)다. 키는 이름표에만 쓰는 런타임 서명 키(`NURITEO_RUNTIME_SIGNING_KEY_FILE`, 32바이트 base64url)다. 미리보기 서명 키는 Core도 갖고 미리보기 바인딩, 공개 미리보기 입장 증명, 미리보기 클라이언트 쿠키를 서명하므로, 같은 키를 쓰면 Core나 그 용도들의 실수가 런타임 출처를 만드는 힘이 된다. 운영(루프백이 아닌 앱)에서는 이 키가 필수이고 미리보기 키와 같은 값이면 거절한다. 다른 키로 조용히 대신하지 않는다. 루프백 앱에 `.localhost` 런타임 도메인인 개발 환경에서만, 변수가 없으면 미리보기 키를 쓴다(`chooseRuntimeSigningKey`). 그때도 MAC 입력의 접두어가 용도를 가른다. 미리보기 바인딩의 서명 입력(16바이트 ‖ 포트 2바이트)과 길이와 접두어가 달라 서로 대신할 수 없다(시험, `runtime-origin-config.test.ts`).
- **키 교체.** 미리보기 서명에도 이전 키 목록이 없어서 런타임 키에도 두지 않았다. `id`가 키에서 나오므로 키를 바꾸면 모든 런타임 출처가 바뀐다. 열린 프레임은 다음 요청부터 404라 다시 불러야 하고, 옛 출처의 OPFS(커널에만 있는 `node_modules`, `.git`, 작업 공간이 담지 못하는 파일)는 새 출처에서 보이지 않는다. 작업 공간 파일은 서버에서 다시 동기화된다. 그래서 키는 유출이 의심될 때만 바꾼다.
- **이름표가 묶는 것.** 사용자와 프로젝트다. 만료와 접근 권한은 묶지 않는다. 이름표는 권한이 아니다. 런타임 출처는 정적 커널 파일만 주고 프로젝트 데이터는 앱이 세션으로 확인한 뒤 프로토콜로 넘긴다. 그래서 접근이 끊긴 사용자가 옛 이름표를 다시 써도 얻는 것은 정적 파일과 자기 브라우저에 남은 그 출처의 저장소뿐이다. 다른 프로젝트의 이름표를 써도 그 프로젝트의 파일은 앱이 주지 않는다.
- **누가 만드나.** Studio 페이지의 서버 컴포넌트다. 이미 세션으로 프로젝트를 읽었고(`loadProjectContext`) 현재 사용자를 API에서 받는다. 브라우저는 이름만 받는다.
- **누가 확인하나.** 미들웨어가 이름표의 `mac`을 확인한다. 틀리면 404다. 사용자와 프로젝트는 이름에 드러나지 않는다(DNS 질의에 남지 않는다).
- **바인딩이 강제하지 않는 것.** 이름은 비밀이 아니어도 된다. 런타임 문서는 `frame-ancestors <앱 출처>`라서 앱 페이지만 넣을 수 있다. 앱 밖의 최상위로 열거나 다른 사이트가 넣으면 저장소 분할 열쇠가 달라 그 프로젝트의 OPFS가 보이지 않는다(아래 증거).
- **사이트.** 런타임 도메인은 앱과 다른 등록 가능 도메인이어야 한다. 출처만 다르면 SameSite 쿠키, 저장소 분할, Chrome의 사이트 격리가 앱과 같은 묶음으로 본다. 설정은 앱 호스트와 같거나, 앱 호스트를 품거나, 그 하위이거나, 마지막 두 이름표가 같으면 거절한다. 등록 가능 도메인(eTLD+1)은 이름표가 둘 이상이라, 같은 등록 가능 도메인의 두 이름은 늘 마지막 두 이름표가 같다. 그래서 공개 접미사 목록 없이도 같은 사이트를 받아들이지 않는다. 대가로 `co.uk` 같은 다단 접미사 아래의 서로 다른 사이트도 거절한다. 스위치가 켜지면 미리보기 도메인도 같은 규칙으로 앱과 다른 사이트여야 한다(커널 미리보기는 게스트 페이지를 낸다). 런타임과 미리보기 도메인은 같거나 한쪽이 다른 쪽 아래이면 거절한다(한쪽이 다른 쪽 호스트를 삼킨다). 운영에서는 런타임 도메인이 이름표 둘 이상이어야 한다.
- **잘못된 설정.** 스위치가 켜진 운영 배포에서 런타임 도메인이 없거나, 위 규칙에 걸리거나, 와일드카드 준비 표시(`NURITEO_RUNTIME_WILDCARD_READY=true`)와 https가 없거나, 런타임 키가 없거나 미리보기 키와 같으면 Next 서버가 시작하지 않는다(`apps/web/src/instrumentation.ts`, `runtime-config.ts`). 시작 뒤에 바뀌어도 Studio 페이지는 이름을 만들지 않고 오류 화면을 보이며, 미들웨어는 그 런타임 도메인의 호스트와 커널 미리보기에 503을 준다. 런타임 호스트가 앱으로 넘어가지 않는다. 루프백 개발에서 런타임 도메인이 없으면 전처럼 커널 없이 돈다.
- **검사가 보지 못하는 것.** `NURITEO_EXTERNAL_URL`의 호스트만 본다. 운영자가 같은 앱을 다른 이름(별칭 도메인)으로도 내거나, 런타임 도메인의 등록 가능 도메인에서 다른 서비스를 돌려 그 도메인 전체에 쿠키를 심으면 검사는 모른다. 운영 문서가 런타임 도메인을 이 용도에만 쓰라고 요구한다.

**앱과 프레임 사이의 프로토콜.** 처음 한 번만 창 메시지를 쓴다. 이후는 `MessagePort` 하나로 주고받는다. 양쪽이 경계에서 모든 메시지를 해석한다. 앱은 프레임을 믿지 않는다. 프레임이 탈출한 게스트에게 넘어갔다고 가정한다.

1. 프레임이 부모에게 `{kind: "vk-runtime-ready", version: 1}`를 보낸다. 대상 출처는 `?app=`이고, `location.ancestorOrigins[0]`과 같아야 한다. 부모가 없으면(최상위) 부팅하지 않는다.
2. 앱은 `event.source`가 자기 iframe이고 `event.origin`이 런타임 출처일 때만 `{kind: "vk-runtime-connect", version: 1}`와 포트를 보낸다. 대상 출처를 런타임 출처로 지정한다. 프레임은 `event.origin`이 앱 출처인 첫 연결 하나만 받는다. ready 전에 보낸 메시지는 사라지므로 앱은 ready를 기다린다.
3. 포트 위의 요청(앱에서 프레임으로)은 `{id, op, ...}`다. 응답은 `{kind: "reply", id, ok, value | failure}`다.

| op | 인자 | 답 |
|---|---|---|
| `boot` | `storage: "persistent" \| "memory"`, `project` | 없음, 또는 `WorkbenchFailure` |
| `read` | `path` | 바이트 또는 `null` |
| `write` | `path`, 바이트, `mode?` | 없음 |
| `mkdir`, `remove` | `path` | 없음 |
| `symlink` | `target`, `path` | 없음 |
| `list` | `root` | `{path, kind}[]`, `node_modules`와 `.git`은 건너뜀 |
| `watch-tree`, `watch-entries` | `root` 또는 `path` | 감시 번호 |
| `unwatch` | 감시 번호 | 없음 |
| `invalidate` | `FsChange` | 답 없음 |
| `terminal-open` | `cols`, `rows`, `cwd`, `env` | 터미널 번호 |
| `terminal-input`, `terminal-resize` | 터미널 번호와 내용 | 답 없음 |
| `terminal-close` | 터미널 번호 | 없음 |
| `net` | 게스트 포트 하나 | 그 포트에만 묶인 커널 넷 포트(옮겨짐) |
| `sync`, `stats`, `panic`, `close` | 없음 | 커밋, 측정값, 오류 주입, 종료 |

4. 프레임이 먼저 보내는 사건은 다섯 가지다. `output {terminal, bytes}`, `exit {terminal, status}`, `changed {watch, path?}`, `port {listening, addr}`, `died {message}`.
5. 앱 쪽 해석 규칙. 경로는 길이 4096 이하에 `..`, 빈 조각, NUL이 없어야 한다. 바이트는 `Uint8Array`이고 크기 상한이 있다(출력 조각 1 MiB, 파일 64 MiB). 번호는 앱이 연 것이어야 한다. 어긋난 메시지는 버리고 센다. 앱은 프레임에 쿠키, CSRF 토큰, 세션 정보를 주지 않는다. 주는 것은 프로젝트 파일, 터미널 입력, 창 크기뿐이다.

**교차 출처 격리와 저장소.** 앱 페이지는 이미 COOP `same-origin`, COEP `require-corp`다. iframe은 `allow="cross-origin-isolated"`와 `sandbox="allow-scripts allow-same-origin"`을 단다. `sandbox`는 최상위 탐색, 팝업, 폼을 막는다. 프레임과 워커 문서는 COEP `require-corp`, CORP `cross-origin`으로 응답한다. `credentialless` iframe은 쓰지 않는다. 그 iframe은 일회용 저장소 분할을 받아 OPFS가 페이지와 함께 사라진다(추론, 사양). 이 프로젝트는 응답 헤더를 직접 정하므로 필요도 없다.

Chrome 158 실험 결과(확인, 원형 서버, 앱 `127.0.0.1`, 런타임 `k-….runtime.localhost`):
- `crossOriginIsolated`는 프레임과 그 워커에서 `true`다. `SharedArrayBuffer`가 있다. 워커에서 OPFS `createSyncAccessHandle`이 된다. 프레임에서 서비스 워커를 등록할 수 있다. `sandbox`가 있어도 같다.
- 프레임이 앱에 보낸 요청은 `Sec-Fetch-Site: cross-site`이고 `SameSite=Lax` 쿠키가 실리지 않는다. 응답은 앱의 CORP `same-origin` 때문에 읽히지 않는다.
- Chrome 기본값(저장소 분할 켜짐)에서 프레임의 저장소 열쇠는 (앱 사이트, 런타임 출처)다. 같은 프로필에서 브라우저를 다시 켜도 OPFS 값이 남는다(1, 2, 3으로 증가). 같은 런타임 출처를 최상위로 열면 다른 저장소다(1부터). 다른 프로젝트의 런타임 출처도 다른 저장소다.
- 서드파티 쿠키를 막은 프로필에서도 분할된 OPFS, localStorage, 서비스 워커가 동작하고 남는다. 쿠키만 막힌다.
- 비공개 창(기록 없는 컨텍스트)에서는 같은 컨텍스트 안에서만 남는다. 컨텍스트를 닫으면 사라진다.
- **함정.** Playwright는 `ThirdPartyStoragePartitioning`을 끈다. 끈 상태에서 서드파티 쿠키를 막으면 프레임의 OPFS가 `SecurityError`, 서비스 워커 등록이 거부된다. 실제 사용자 브라우저와 다르므로 시험 하네스는 이 기능을 다시 켠다.
- 결론. 분할은 오히려 원하는 성질이다. 프로젝트 저장소는 앱 페이지 아래에서만 열린다. Storage Access API나 최상위 팝업은 필요 없다.

**런타임 출처가 제공하는 것.** 같은 Next 앱이 호스트 이름으로 나눠 제공한다(미리보기 호스트와 같은 방식). 정적 버킷으로 옮기려면 아래 헤더를 그대로 붙이면 된다.

| 경로 | 헤더 |
|---|---|
| `/kernel-runtime/frame.html` | CSP `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self'; frame-ancestors <앱 출처>; base-uri 'none'`, `no-store` |
| `/kernel-runtime/manifest.json` | `no-store` |
| `/kernel-runtime/<revision>/*` | `immutable`. `module-sw.js`만 `no-cache` |
| `/kernel-runtime/<revision>/process-worker.js` | CSP `default-src 'none'; script-src 'self' data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'` |

모두 COEP `require-corp`, CORP `cross-origin`이다. 프로세스 워커의 CSP는 이제 `'self'`라서 요청의 `Host`에 기대지 않는다. 그래서 `immutable` 캐시에 다른 호스트의 CSP가 섞일 일이 없다. 런타임 출처에는 앱의 번들도 자격 증명도 없으므로 `'self'`로 넓혀도 잃는 것이 없다. 앱 호스트의 `/kernel-runtime/`은 404다.

**미리보기.** 미리보기 출처는 지금처럼 서명된 `r-<id>-p<port>`이고, 바인딩은 기존 `POST /api/runtime-preview/bindings`가 만든다. 스위치가 켜지면 미들웨어가 미리보기 호스트에서 `/__vk_preview/sw.js`와 `client.js`를 주고, 서비스 워커가 아직 없는 내비게이션에는 부트스트랩 문서를 준다. 서비스 워커는 `servePreview`다.

- **포트 하나.** 미리보기 문서가 앱에 커널 포트를 청하면, 앱은 자기가 만든 미리보기 출처인지 표에서 찾고 그 출처의 포트로 프레임에 `net {port}`를 보낸다. 커널 워커의 `net` 명령은 `only` 포트를 받는다. 그 넷 포트는 그 포트의 리스너에만 연결되고, 그 포트의 포트 사건만 받는다. 그래서 한 미리보기가 같은 프로젝트의 다른 리스너(데이터베이스, 다른 개발 서버)에 닿지 못한다.
- **HMR.** Vite 자신의 클라이언트가 주입된 WebSocket 덮개를 거쳐 커널 안의 Vite에 붙는다. 편집기의 변경은 `StudioKernel`의 동기화로 커널 파일이 되고 Vite의 감시가 받는다. 그래서 이 경로에서는 `runtime-preview/hmr.js`와 앱의 `hotUpdatePreviews` 다리를 쓰지 않는다.
- **패널.** 포트 사건이 패널을 움직인다. 리스너가 생기면 그 포트를 보이고, 닫히면 잠시 기다렸다가(다시 시작) 비운다. 같은 페이지 안에서는 포트마다 미리보기 출처를 다시 쓴다. 서비스 워커가 이미 등록되어 있으므로 만료된 바인딩도 내비게이션은 서비스 워커가 받는다.

**위협 모델.** 악성 npm 패키지를 기준으로 쓴다.

| | 바꾸기 전(같은 출처) | 바꾼 뒤(런타임 출처) |
|---|---|---|
| 자기 프로젝트 파일 | 읽고 쓴다 | 읽고 쓴다. 동기화로 편집기와 다음 저장에 실린다 |
| 바깥 네트워크 | CSP가 막음, 중계 정책을 따름 | 같음 |
| 앱의 세션 쿠키, API | Node 계층이 뚫리면 CSP 한 겹 | 다른 사이트라 쿠키가 없고, CORP와 CORS가 응답을 막는다 |
| 앱의 localStorage, IndexedDB, OPFS, Cache Storage | Node 계층이 감출 뿐 같은 출처 | 다른 출처이고 다른 분할이다 |
| 다른 프로젝트의 파일 | 같은 출처 OPFS 안의 다른 디렉터리 | 다른 출처의 저장소 |
| 앱 탭, BroadcastChannel, 앱 문서 | 같은 출처라 닿을 수 있음 | 앱에는 위의 프로토콜로만 말한다 |
| 시간 부채널로 앱 메모리 읽기 | 같은 렌더러 프로세스 | 다른 사이트라 사이트 격리로 다른 프로세스다(아래에서 확인) |

- **Node 계층을 완전히 뚫으면.** 런타임 출처 하나를 얻는다. 그 프로젝트의 파일, 그 프로젝트의 커널, 그 프로젝트의 프로토콜 포트다. 프로토콜로 앱에 보낼 수 있는 것은 파일 내용, 터미널 출력, 포트 사건뿐이고 앱이 해석해서 받는다.
- **남는 위험.** 같은 런타임 도메인 아래의 프로젝트들은 운영 도메인에서 같은 사이트라 한 렌더러 프로세스를 나눌 수 있다. 저장소는 출처마다 따로지만 시간 부채널은 막지 못한다. 도메인을 Public Suffix List에 올리면 프로젝트마다 다른 사이트가 된다. 개발용 `*.localhost`는 이미 이름마다 다른 사이트다(추론, Chrome의 등록 도메인 규칙). 탭의 CPU와 메모리를 다 쓰는 서비스 거부는 막지 않는다. 바깥 연결 중계의 남용은 중계 정책 몫이다(`vk/npm`). 미리보기 출처는 자기 포트에만 닿는다.
- **임베더의 몫.** 런타임 도메인의 와일드카드 DNS와 TLS, 앱과 다른 사이트인 도메인 선택, 서명 키 보관, CSP와 COEP를 지우지 않는 프록시다.

**서버가 더할 것.** 이름을 만드는 데는 Rust 서버의 변경이 필요 없다. 서명은 Next가 하고, 접근 확인은 이미 하는 `getProject` 호출이다. 런타임 도메인과 런타임 키는 Next만 읽고, 검사도 Next가 시작할 때 한다(위 "잘못된 설정"). Core의 설정 스키마는 미리보기 도메인을 앱 호스트와 같은지만 본다(`crates/nuriteo-server/src/config/load.rs`). 스위치를 켠 배포의 미리보기 도메인 사이트 검사는 Next가 대신하고, Core 쪽을 맞추는 일은 남아 있다. 운영 절차(DNS, 와일드카드 인증서, 프록시, 변수)는 `deploy/compose/README.md`의 "Virtual kernel runtime origin"에 있다. Helm 차트와 compose 파일, 웹 이미지 빌드는 아직 런타임 도메인과 스위치를 넘기지 않는다. 시험 환경은 `*.localhost`와 시험용 키로 이를 대신한다.

**구현한 것 (vk/sandbox).**

- **조각.** `apps/web/src/runtime/kernel/`의 `runtime-origin.ts`(설정, 이름표, 헤더), `kernel-frame-protocol.ts`(메시지와 양쪽 해석기), `kernel-frame.ts`(앱 쪽 `FramedWorkbench`), `kernel-frame-main.ts`(프레임 쪽, `kernel-frame.js`로 묶음), `kernel-preview-origin.ts`, `kernel-preview-state.ts`(창의 상태 기계), `preview-worker-main.ts`와 `preview-client-main.ts`(미리보기 출처의 서비스 워커와 클라이언트)다. 창은 `apps/web/src/projects/studio/_components/studio-kernel-preview.tsx`가 움직인다.
- **설계와 달라진 것.** 프레임 문서의 CSP가 `connect-src 'self'`라서, 탈출한 프레임은 앱으로 `fetch`조차 못 한다(no-cors 포함). 앱으로 요청을 보내는 유일한 길은 자기 자신을 앱 URL로 탐색시키는 것이고, 그 요청에도 세션 쿠키가 실리지 않는다(확인, `kernel-sandbox-browser.test.ts`). `localhost` 앱과 `*.runtime.localhost`는 Chrome에서 서로 다른 사이트다(확인, `Sec-Fetch-Site: cross-site`).
- **함정.** 커널 워커에 보내는 메시지의 옮김 목록을 `KernelWorkbench.open`이 버리고 있었다. `netPort`가 `DataCloneError`로 실패했다. 고쳤다. 실행 중인 게스트의 프로세스 워커는 `Atomics.wait`에 멈춰 있어 개발자 도구가 그 안에서 코드를 돌리지 못한다. 탈출 시험은 다음 게스트를 기다리는 워커(같은 출처, 같은 CSP, 같은 전역)를 쓴다.
- **스위치가 켜졌을 때 바뀌는 것.** 출시된 런타임이 작업 공간을 열 때 스스로 미리보기를 시작하던 것을 멈춘다. 미리보기 창은 커널이 맡는다. 실행 버튼은 활성 터미널에 `npm run dev`를 입력한다(`npm`은 `vk/npm`이 넣는다).

### 단계 3. Node 계층을 커널 위로

- Node v24의 `lib/`를 들여오고 부트스트랩을 프로세스 워커에서 돌림
- 바인딩을 시스템 콜 위에 구현. 순서는 P3의 사용 기록(`used-members.json`)을 따른다. `fs`, `buffer`, `util`, `process_methods`, `timers`, `task_queue`, `stream_wrap`과 `pipe_wrap`, `process_wrap`, `spawn_sync`
- ESM 로더와 서비스 워커의 `/__vfs/` 응답, 커널 옆의 모듈 해석과 패키지 대체표
- inotify 기반 `fs.watch`
- 저장소 백엔드(packfs와 OPFS)
- `worker_threads`를 태스크와 채널로, `node:wasi`를 커널 시스템 콜 위로
- 삭제: `MemoryPackageManagerWorkspace`, 작업 공간 스냅샷 복사, 정규식 `child_process`, `ShellRuntime.files`, `MemoryOpfs`, 병렬 스케줄러 모델, 단계 1b의 `fs` 덧댐과 JSON 페이로드 바인딩

통과 기준: Node 스크립트가 파일을 쓰면 에디터가 inotify로 알게 된다. 새로고침 뒤에 파일이 남아 있다. `tests/compatibility`의 패키지 관리자 테스트가 새 경로에서 통과하거나 대체 테스트로 교체된다.

### 단계 4. 소켓과 실제 Vite

- 루프백 소켓과 `socketpair`, `net`과 `http` 서버를 스트림 소켓 위로
- 미리보기를 커널 소켓 경유로, WebSocket 연결
- `tcp_wrap`, `cares_wrap`, `http_parser`(llhttp wasm) 바인딩
- 삭제: `frameworks/vite-*`, `net/loopback.ts`, 가짜 Vite 패키지

통과 기준 (G1의 절반): 실제 Vite dev 서버가 뜨고, 미리보기에 페이지가 보이고, 파일 수정이 HMR로 반영된다.

### 단계 5. 실제 npm

- npm CLI가 요구하는 나머지. `crypto`와 `zlib` 바인딩(wasm 라이브러리, 8.5절), TLS 자리의 다리(P7), 수명 주기 스크립트의 `spawn`
- 삭제: `registry-installer`, 설치 계획 파일들, `cli-registry`

통과 기준 (G1): 빈 프로젝트에서 실제 `npm install`과 `npm run dev`가 동작한다. unkernel 수치와 나란히 잰 결과를 기록한다.

### 단계 6 이후

G2(Next), G3(wasm 실행기와 libc), G4(번역기)는 G1의 결과를 본 뒤 각각 설계한다.

**G2 첫 결과 (Next.js 16.5.1, React 19.3.1).** 수정하지 않은 App Router 프로젝트가 Chrome 158에서 `npm install`부터 `next start`까지 동작했다(`pnpm test:next-chrome`). 실제 npm이 로컬 레지스트리에서 설치하고, `next dev --webpack`이 미리보기에서 수화, Server Action, 라우트 처리기, 엣지 미들웨어, 요청 뒤 `headers()`와 `cookies()`, Fast Refresh, 오류 오버레이까지 통과했다. `next build --webpack`과 `next start`, 이미지 최적화(`@next/safe-image-optimization`의 wasm 판)도 통과했다. SWC는 Next가 실행 중에 레지스트리에서 받는 `@next/swc-wasm-nodejs`다.

| 단계 (3회, 중앙값과 범위, ms) | 호스트 Node (wasm SWC) | Chrome의 가상 커널 |
|---|---|---|
| `npm install` | 3,086 (2,870~4,021) | 3,768 (3,719~4,190) |
| `next dev` 준비 | 240 (238~247) | 1,275 (1,272~1,287) |
| 첫 페이지 | 4,150 (3,461~4,362) | 3,747 (3,568~3,847) |
| Fast Refresh | 778 (647~946) | 81 (81~88) |
| 서버 컴포넌트 수정 | 171 (170~174) | 83 (81~91) |
| `next build` | 8,110 (8,082~9,516) | 10,677 (10,324~11,352) |
| `next start` 준비 | 163 (134~188) | 510 (509~515) |

- 호스트의 Fast Refresh는 첫 페이지 직후 webpack 캐시 저장과 겹친 값이다. 8초 기다린 뒤에는 266 ms(213~282)였다. 탭의 렌더러와 GPU 프로세스 상주 메모리 합은 최대 3.0 GiB였다.
- 첫 페이지와 그 뒤 상호작용(6.1초) 동안 dev 서버 워커는 5.7초가 바빴다. zlib(webpack 캐시 압축, `node-native.wasm`) 1.1초, 계층 JS 0.9초, `await` 변환을 위한 acorn 파싱 0.6초, webpack 0.6초, wasm SWC 0.6초 순이었다(CPU 프로파일).
- 동작하지 않는 것: 기본 설정의 Turbopack(아래 묶음기 기본값을 보라), `next/font/google`(Google 글꼴 요청을 허용 목록이 막아 build가 실패한다). 미리보기의 쿠키는 서비스 워커의 쿠키 통이 맡는다(9.2절). Server Action의 `cookies().set()` 뒤 리디렉션한 페이지가 그 값을 읽는다(확인, `pnpm test:next-chrome`).

**묶음기 기본값.** Next.js 16의 기본 묶음기 Turbopack은 네이티브 바이너리라 이 런타임에서 로드되지 않는다. 그래서 기본은 webpack이다. 모든 Node 프로세스가 `IS_WEBPACK_TEST=kernel-default`로 시작하고, Next는 이를 `--webpack`으로 읽는다. 결정은 프로세스가 시작하는 한 곳(`packages/node-layer/src/next-bundler.ts`)에서 그 프로세스의 argv와 환경으로 내린다. 사용자가 Turbopack을 명시하면(Next CLI의 `--turbopack`이나 `--turbo`, 또는 `TURBOPACK`) 기본값을 빼고, 커뮤니티 패키지 `@swissspidy/next-turbopack-wasi`(Turbopack의 WASI 빌드)를 그 README대로 `__INTERNAL_CUSTOM_TURBOPACK_BINDINGS`로 지정한다. Next가 Turbopack을 고른 뒤 넣는 `TURBOPACK`을 dev 서버와 빌드 워커가 물려받으므로 자식도 같은 묶음기를 쓴다. 패키지가 없으면 Next를 시작하기 전에 설치할 한 줄을 알리고 1로 끝난다. 사용자가 직접 넣은 `IS_WEBPACK_TEST`는 건드리지 않는다. 패키지는 Next 릴리스마다 빌드되고 지금 최신은 16.5.0용이다. Next 16.5.1에서는 `overrides`가 있어야 설치되고(없으면 `ERESOLVE`), 마이너 버전이 다르면 거부한다(호스트에서 16.4.6과 묶으면 빌드 끝에 napi 오류로 실패했다).

next-app, Chrome, 게스트 CPU 기본값, 번갈아 3회, 중앙값과 범위(`pnpm test:next-chrome`과 `test:next-turbopack-chrome`의 같은 여정). 메모리는 주 렌더러의 `phys_footprint`다. 다른 에이전트의 Chrome 테스트가 함께 돌았다(부하 평균 5~13).

| 단계 (ms) | webpack | Turbopack | Turbopack, `pollIntervalMs: 100` |
|---|---|---|---|
| 첫 페이지 | 3,963 (3,876~4,053) | 3,401 (3,294~3,629) | 3,579 (2,988~3,758) |
| Fast Refresh | 101 (87~116) | 256 (198~395) | 154 (140~168) |
| 서버 컴포넌트 수정 | 96 (87~98) | 319 (315~334) | 119 (109~127) |
| `next build` | 8,693 (8,340~9,068) | 7,087 (6,456~7,253) | 7,108 (6,851~7,638) |
| `next start` 첫 페이지 | 279 (252~323) | 573 (546~582) | 550 (539~572) |
| 최대 / 유휴 메모리 | 1.5 / 1.5 GiB | 2.4 / 1.9 GiB | 2.5 / 1.9 GiB |
| 유휴 워커 수 | 8 | 19 | 19 |

- Turbopack의 수정 반영이 느린 원인은 감시 방식이다. WASI에는 파일 이벤트가 없어 패키지의 Turbopack이 notify의 폴링 감시기로 300 ms마다 디렉터리를 읽는다. 커널의 inotify를 쓸 길은 패키지를 고치지 않고는 없다. `next.config`의 `watchOptions.pollIntervalMs`가 이 간격을 바꾼다. 100이면 서버 수정이 119 ms, 50이면 129 ms(123~132)와 Fast Refresh 97 ms였고, 유휴 중 렌더러 CPU는 10%에서 50일 때 20%로 늘었다. 이 값은 webpack의 감시도 폴링으로 바꾸므로 플랫폼 기본값으로 넣지 않았다.
- `create-next-app` 기본 템플릿은 Turbopack에서 첫 페이지가 끝나지 않는다. `○ Compiling / ...`에서 멈춘다. Tailwind를 `turbopack.rules`의 로더로 쓰든 PostCSS로 쓰든, 아무 일도 하지 않는 로더 하나만 있어도 같다. 호스트 Node 24에서도 같아서 커널 문제가 아니다. 로더 워커 스레드가 바인딩을 다시 `require`해 WASI 인스턴스를 하나 더 만드는 것이 보였다(원인은 추정). 그래서 지금 기본 템플릿을 그대로 쓰려면 webpack과 PostCSS 설정, `lightningcss-wasm`이 필요하다.

## 14. 받아들인 절충

- 커널 워커 하나가 모든 시스템 콜을 직렬로 처리한다. 프로세스가 많아지면 커널이 병목이 될 수 있다. 대신 잠금이 없고 상태 손상 경로가 없다. 전송 실측(7.2절)이 이 절충을 지지한다.
- JS 실행기는 `fork`를 지원하지 않는다. `fork`에 의존하는 JS 도구는 드물다(제 지식, G1 대상에서 확인 필요).
- 시스템 콜 없이 도는 JS 루프는 `SIGINT`에 반응하지 않는다. 강제 종료로 보완한다.
- Linux 구조체 배치를 JS에서도 쓴다. JS 쪽에 인코딩 비용이 생긴다. 대신 ABI가 하나다.
- 파일 메타데이터 전체를 메모리에 둔다. 파일 10만 개에서 수십 MB로 본다(추측). 대신 `stat`이 저장소에 가지 않는다.
- 프로세스는 스냅샷하지 않는다.

## 15. 고려했다가 택하지 않은 구조

**커널을 공유 메모리로 각 워커에 올리기.** wasm 스레드로 빌드한 커널을 모든 프로세스 워커가 같은 메모리 위에 인스턴스화하고, 시스템 콜을 함수 호출로 부른다. 전송 비용이 0에 가깝다. 택하지 않은 이유는 세 가지다. 커널 전체에 잠금이 필요해진다. wasm 스레드용 표준 라이브러리 빌드가 지금의 안정 툴체인(1.97.1, 확인)으로 되지 않는다(제 지식). 프로세스 워커가 커널 메모리를 직접 볼 수 있어 격리가 약해진다. 전송 실측에서 왕복이 0.2 µs 미만이라 얻는 것도 작다. `Kernel::syscall` 진입점이 하나이므로 나중에 이 구조로 옮기는 길은 막히지 않는다.

**자체 모양의 ABI 유지하기.** 지금의 `fs.open`, `pty.read` 같은 고수준 명령을 늘려 간다. 구현은 더 빠르다. 택하지 않은 이유는 wasm 실행기와 번역기를 붙일 때 Linux 시스템 콜을 이 명령들로 번역하는 계층이 따로 필요해지고, 의미의 기준이 없어 대조 테스트를 할 수 없기 때문이다.

**unkernel을 주 경로로 쓰기.** 모든 것이 수정 없이 돌지만 JS가 10~70배 느리고 커널이 GPL-2.0이다(실측과 확인, 이전 벤치마크).

**실제 Node를 wasm으로 컴파일하기.** BrowserPod의 방식이다. 호환성이 가장 높지만 그들은 자체 컴파일러를 썼고(문서 조사), 공개 도구로 V8 없는 Node를 빌드하는 길을 확인하지 못했다.

## 16. 미결 사항과 위험

- **`AsyncLocalStorage`.** 엔진 지원이 없어 계층이 `then`, `await`, 바인딩 콜백을 대신 이어 준다(8.5절). Next 16의 dev, build, start가 이것으로 동작했다. ES 모듈과 바인딩 콜백의 구멍은 닫았다. 엔진이 직접 부르는 thenable의 `then`에서 프레임을 읽는 라이브러리가 나오면 다시 위험이 된다.
- **npm의 네트워크 경로.** 레지스트리의 CORS 동작에 의존한다(P7). 바뀌면 중계가 필수가 된다.
- **암호의 속도.** OpenSSL에 어셈블리가 없다. 호스트 대비 RSA-2048 서명이 약 7배, P-256 서명이 약 40배, 상수 시간 AES가 약 200배 느렸다(확인). 1024비트 DH 매개변수 생성이 10초를 넘어 Node 테스트 둘이 시간 초과로 실패한다. 비동기 AES를 SubtleCrypto로 보내는 길이 남아 있다.
- **wasm 바인딩의 속도와 메모리.** Rolldown이 인스턴스마다 1 GiB를 예약한다. 브라우저에서의 빌드 속도를 재지 않았다.
- **커널 처리기의 실제 시간.** 전송만 쟀다. 바쁜 프로세스가 많을 때 커널 워커 하나가 한계가 된다(P1 실측).
- **서비스 워커의 수명.** 강제 종료 뒤 복구는 확인했지만 Chrome의 실제 유휴 종료와 요청당 5분 제한은 시험하지 못했다(P4).
- **미리보기의 WebSocket.** 주입 스크립트가 Vite 클라이언트의 연결 방식을 모두 덮는지 확인이 필요하다.
- **`tests/compatibility` 55개 파일.** 대부분 지울 내부 타입에 묶여 있다(확인). 단계 3에서 무엇을 옮기고 무엇을 지울지 정해야 한다.
- **기존 저장소 문제 두 가지.** wasm 산출물이 소스와 어긋나 있다(실측). CI가 부르는 스크립트 세 개가 `package.json`에 없다는 조사 보고가 있다(미확인).

## 17. 첫 구현 단위

단계 1a의 첫 단위는 끝났다. 다음은 1a의 남은 부분이고, 그다음이 1b다. 1b의 전송 계층(TypeScript)은 Rust 쪽과 파일이 겹치지 않아 병렬로 진행한다.

## 18. 단계 1a에서 확정할 명세 항목

처리기를 쓰기 전에 값이 정해져야 하는 것들이다. 각 항목은 대조 테스트나 Node의 실제 동작으로 확인한다.

| 항목 | 정할 것 |
|---|---|
| 정체성 | `uname`의 각 필드, `process.arch`, libc 보고값 (P6) |
| 사용자 | uid와 gid의 기본값, `umask`, `HOME` |
| `/etc` | `passwd`, `hosts`, `resolv.conf`의 내용 |
| `/proc` | `self/exe`, `self/fd`, `self/stat`, `cpuinfo`, `stat`, `meminfo` |
| CPU와 메모리 | `sched_getaffinity`, `sysinfo`. `os.cpus()`와 `os.totalmem()`이 읽는다 |
| TTY | `TCGETS`, `TCSETS`, `TIOCGWINSZ`, `TIOCSWINSZ`, `TIOCSPGRP`, `FIONBIO`. 지금의 termios는 플래그 네 개뿐이다(확인, `io/termios.rs`) |
| 시계 | 워커마다 `performance.timeOrigin`이 다르다. 단조 시계는 커널 호스트 하나가 제공한다 |
| 난수 | `getrandom`. 브라우저의 `getRandomValues`는 호출당 65,536바이트 상한이 있어 나눠 부른다 |
| 한도 | `prlimit`과 `RLIMIT_NOFILE` |
| 현재 디렉터리 | 디렉터리가 옮겨지거나 지워졌을 때의 동작. `cwd`는 경로가 아니라 inode 참조다 |
| 상속 | `O_CLOEXEC`와 `nuriteo_spawn`, 시그널 설정의 상속 |

## 19. 검토에서 바뀐 것

독립 검토가 찾은 문제와 그에 따른 변경이다. 검토의 지적 중 코드로 확인할 수 있는 것은 확인했다.

| 지적 | 변경 |
|---|---|
| 채널이 요청 하나만 받으면 걸어 둔 `epoll_pwait` 동안 다른 호출을 못 보낸다 | 슬롯 둘(`sync`, `park`), 논블로킹 디스크립터와 단일 `epoll` 대기 (7.1) |
| 실제 Vite 8은 wasm 바인딩, WASI, `worker_threads`를 쓴다 | G1 범위에 추가, 플랫폼 정체성 실험 P6 (2, 5.1) |
| 처음부터 다시 실행하면 큰 `write`, `connect`, 상대 시간 제한이 틀린다 | `Resume` 상태와 절대 기한 (6.5) |
| 바깥 `fetch`는 `epoll`이 보지 못한다 | 호스트 작업을 살아 있는 핸들로 계산, npm 경로를 P3에 추가 (8.3, 9.1) |
| 단계 1이 출시된 경로를 지우고 너무 크다 | 1a와 1b로 분리, `fs` 덧댐 유지, 삭제는 단계 3 (13) |
| 커널이 죽으면 모든 대기가 영원히 걸린다 | `fatal` 표시와 `EIO`, 저널 커밋 규칙 (7.1, 6.4) |
| 대조 테스트가 x86-64, root, 순차 스크립트에서 거짓 확신을 준다 | arm64 러너, 필드 비교, 멈춤 단계, 비 root (11.1) |
| 포인터를 오프셋으로 바꾸는 규칙만으로는 중첩 구조를 못 옮긴다 | 표가 인자의 방향, 크기, 중첩을 기술 (5.2) |
| OPFS 배타 잠금, 팩의 무한 증가 | 프로젝트별 Web Lock, 압축, 스냅샷의 구간 고정 (6.4) |
| `.bin`의 `env` 셔뱅, `sh -c`, `fork` IPC, pid 1, `spawnSync` | 내장 `env`와 `sh`, `socketpair`, 커널 안의 초기 태스크, `ppoll` 루프 (8.1, 8.2) |
| `localhost`가 `::1`로 풀릴 수 있다, 응답은 흘려보내야 한다 | 리스너의 실제 주소로 연결, 스트림 응답 (9.2) |
| WebSocket 주입 지점에 대한 근거가 틀렸다 | 근거를 `runtime-preview/hmr.js`로 고치고 새로 만들 부분을 명시 (9.2) |

## 20. 실험과 구현에서 바뀐 것

| 출처 | 발견 | 변경 |
|---|---|---|
| P1 | 바쁜 클라이언트 8개에서 호출당 2.4 µs. 초인종을 매번 울리면 처리량이 떨어진다 | 기대치 수정, 초인종은 커널이 잠들었을 때만, `nuriteo_readfile` 추가 (7.1, 7.2) |
| P2 | 팩 쓰기 0.19초. 두 번째 탭은 동기 핸들을 열 수 없다. 충돌 뒤 저널에는 `flush`한 항목만 남는다 | 배치 유지, 두 번째 탭 처리와 복구 규칙 수정 (6.4) |
| P3 | Node의 `lib/`가 수정 없이 브라우저 워커에서 돈다. npm은 TLS 소켓을 연다. `AsyncLocalStorage`는 엔진 없이 안 된다 | Node 계층을 바인딩 구현으로 전환, 바깥 HTTP 경로 수정, P7 추가 (8.5, 9.1, 13, 16) |
| P4 | 서비스 워커 경유 네이티브 ESM으로 Vite의 그래프가 연결된다 | ESM 방식 확정, 해석 위치와 변환 목록 (8.5) |
| P6 | `wasm32`로 보고하면 npm이 wasm 바인딩을 고른다. lightningcss와 esbuild는 따로 손봐야 한다 | 플랫폼 보고값 확정, 패키지 대체표 (5.1, 8.6) |
| 1a 구현 | `openat`은 알 수 없는 플래그를 무시한다. 오프셋 0이 `NULL`이어야 한다. libc와 커널의 값이 다른 경우가 있다. 오류 값 일부가 파일 시스템마다 다르다. 쓰이지 않는 코드도 wasm 바이트를 바꾼다 | 해석 규칙, 포인터 규칙, 기준 출처, 기준 파일 시스템, 기능 플래그 (5.1, 5.3, 5.4, 11.1, 13) |

## 21. 1b 전송 계층과 2a 구현에서 바뀐 것

| 출처 | 발견 | 변경 |
|---|---|---|
| 1b | 커널 사망을 `fatal` 표시와 깨움만으로 알리면, 표시를 읽은 직후 잠드는 클라이언트가 영원히 기다린다 | 슬롯 상태에 `dead`를 두고 모든 전이를 비교 후 교환으로 한다 (7.1) |
| 1b | 채널 크기가 두 슬롯에 어떻게 나뉘는지 없었다 | `sync` 1 MiB, `park` 64 KiB. 초인종은 별도 버퍼 |
| 1b | 커널이 한가할 때만 이벤트 루프로 돌아가면 부하 중에 호스트 이벤트가 굶는다 | 8 ms 연속 작업 뒤 한 번 양보한다 (7.3) |
| 1b | 시그널 표시를 누가 지우는지 없었다 | 클라이언트의 확인 호출에서 커널이 지운다 (8.4) |
| 1b | 클라이언트 8개에서 커널 스레드 시간의 47%가 채널 순회였다 | 프로세스가 많아지면 순회를 바꾼다. 위험으로 기록 |
| 1b | 전송 계층은 어느 인자가 길이인지 모른다 | 큰 요청을 짧게 자르는 일은 생성된 `sys.*` 래퍼가 한다. 전송 계층은 `E2BIG`를 던진다 |
| 2a | 재운 호출은 프레임을 소유해야 한다 | 진입점이 `submit(task, slot, frame)`과 `completions()`로 바뀌었다 (12) |
| 2a | 준비 상태는 열린 파일이 아니라 그 밑의 객체에 속한다 | `FileId`는 파이프, eventfd, epoll 객체를 가리킨다 (6.5) |
| 2a | Linux는 멈춘 `read` 중에 `close`돼도 파일을 유지한다 | 재운 호출이 조회한 파일을 붙들어 둔다 |
| 2a | `epoll`의 보고 순서가 프로그램에 보인다 | Linux의 준비 목록 순서를 따른다 |
| 2a | "N번째 단계까지 멈춰 있다"는 실제 Linux에서 시간으로만 확인할 수 있다 | 유예 시간을 두고 확인한다. 정확한 시간은 단언하지 않는다 (11.1) |
| 2a | PTY 이전은 새 커널에 PTY가 있어야 한다 | 단계를 다시 나눴다. 1b 통합, 2a, 2b, 2c (13) |
