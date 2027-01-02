# Linux Test Project

시스템 콜 하나하나와 네임스페이스, 제어 그룹, 터미널이 Linux와 같게 동작하는지 LTP의 시스템 콜 테스트, 컨테이너 테스트, 제어 그룹 테스트, 터미널 테스트로 재는 방법과 그 결과를 적는다. riscv64 Linux 프로그램을 돌리는 실행기(`virtual-kernel-g4.md`)와 커널을 함께 잰다.

## 1. 빌드와 실행

```
pnpm build:kernel-wasm
pnpm build:elf-fixtures
pnpm build:ltp      # tooling/elf/ltp.ts
pnpm test:ltp       # packages/process-runtime/test/ltp.test.ts
```

- **빌드.** 고정한 릴리스(20260930)를 받아 sha256을 확인하고 zig의 C 컴파일러로 riscv64 musl 정적 프로그램을 만든다. LTP의 make는 쓰지 않는다. `configure`가 만드는 `config.h`는 한 번 만들어 `tooling/elf/ltp-config.h`로 두었고, 만든 방법이 그 파일의 머리에 있다.
- **고르기.** LTP의 목록(`runtest/syscalls`, `runtest/syscalls-ipc`, `runtest/containers`, `runtest/controllers`, `runtest/pty`)에서 `testcases/kernel/syscalls`, `testcases/kernel/containers`, `testcases/kernel/pty` 아래의 것, 그리고 `testcases/kernel/controllers`의 `cgroup`과 `memcg`에 있는 C 프로그램을 모두 고른다. 나머지 제어 그룹 테스트는 cgroup v1의 셸 스크립트다. 네트워크 네임스페이스의 테스트 셋(`netns_breakns`, `netns_comm`, `netns_sysfs`, 인자를 달리해 17개)은 셸 스크립트다. LTP의 셸 라이브러리(`testcases/lib`)를 그 안의 프로그램과 함께 빌드해 옆에 둔다. 시그널 테스트도 들어 있다. 커널 모듈을 올리는 것과 NUMA 테스트는 디렉터리째 뺐고(`LEFT_OUT`), musl로 컴파일되지 않는 셋은 빌드하지 않는다(`NOT_BUILT`). 이름 끝이 `_16`, `_64`인 변형은 64비트에서 같은 테스트라 없다. 지원하지 않는 호출의 테스트는 빼지 않는다. 테스트가 스스로 해당 없음을 알리고, 호출이 생기면 저절로 결과가 바뀐다.
- **환경.** 테스트마다 기계를 새로 부팅한다. 앞 테스트가 남긴 것이 뒤 테스트에 닿지 않는다. LTP가 요구하는 대로 모두 root로 돌리고, 사용자 권한이 필요한 테스트는 스스로 `nobody`가 된다. 루트에는 Alpine의 busybox, `/etc/passwd`와 `/etc/group`, 커널에 있는 기능을 적은 `ltp-kconfig`가 있다. 네트워크 네임스페이스의 테스트에는 iproute2의 `ip`와 net-tools의 `ifconfig`, 커널에 든 드라이버를 적은 `modules.builtin`도 준다. 장치에 파일 시스템을 만들어 붙이는 테스트에는 LTP의 설정(`LTP_DEV_FS_TYPE`)으로 ext4를 준다. LTP가 파일을 loop 장치에 걸고 루트에 있는 e2fsprogs의 `mkfs.ext4`로 만든다. 있는 파일 시스템마다 도는 테스트는 ext2, ext3, ext4, tmpfs에서 한 번씩 돈다.
- **결과.** LTP의 종료 코드로 정한다. 0은 통과, 32(`TCONF`)만 있으면 해당 없음, 나머지는 실패다. 테스트마다 출력과 끝난 방식은 `target/ltp-results.json`에 남는다.
- **골라 돌리기.** `LTP=<정규식>`은 이름이 맞는 것만 돌리고 출력을 보이며 목록과 견주지 않는다. `LTP_SHARD=1/4`는 네 개마다 하나를 돌리고 견준다. `LTP_MACHINES`는 한꺼번에 돌리는 기계 수다. `LTP_SECONDS=<초>`는 시험 하나에 그만한 시간을 주고 `LTP_SINGLE_FS_TYPE=<종류>`는 여러 파일시스템을 도는 시험을 하나에서만 돌린다. 느린 것과 멈춘 것을 가릴 때 쓴다.

전체는 기계 여섯 대로 7분쯤 걸린다. CI의 통합 작업은 그만한 시간이 없어 네 개마다 하나(`LTP_SHARD=1/4`)를 돌린다. 전체는 개발자가 돌린다.

## 2. 목록과 규칙

`packages/process-runtime/test/ltp-failures.json`에 통과하지 않는 테스트가 이유와 함께 있다. `failures`는 실패하는 것, `notApplicable`은 해당 없는 것, `unsteady`는 다른 일로 바쁜 기계에서 결과가 달라져 견주지 않는 것이다. 목록과 다르게 끝난 테스트가 하나라도 있으면 시험이 실패한다. 실패로 적힌 테스트가 통과해도 그렇다.

**새 호출을 구현하거나 고치면 그 호출의 LTP 테스트를 목록에서 뺀다.** 빼지 않으면 시험이 실패하므로 잊을 수 없다. CI는 넷 중 하나만 보므로 시스템 콜을 바꾼 사람은 `LTP=<호출 이름>`으로 먼저 보고 전체를 한 번 돌린다. 새로 실패하는 테스트를 목록에 넣을 때는 이유를 적는다.

## 3. 결과

| | 테스트 |
| --- | --: |
| 목록에서 고른 것 | 1456 |
| 빌드한 것 | 1453 |
| 통과 | 1206 |
| 해당 없음 | 169 |
| 실패 | 57 |
| 견주지 않음 | 21 |

해당 없는 것을 빼면 1284개 가운데 1206개(94%)가 통과한다.

### 3.1 실패

| 수 | 묶음 | 이유 |
| --: | --- | --- |
| 24 | `c-library` | 커널이 아니라 C 라이브러리(zig의 musl)의 답이다 |
| 4 | `clone-kinds` | 스레드가 아닌 프로세스끼리 메모리를 나누는 `clone`(`CLONE_VM`)은 부모가 자식을 기다릴 때(`CLONE_VFORK`)만 되고, I/O 문맥과 `SEM_UNDO`도 나누지 않는다 |
| 5 | `many-processes` | `fork`가 메모리를 복사하므로 프로세스 천 개를 30초 안에 만들지 못한다 |
| 4 | `swap` | 스왑이 없다. 이 테스트는 그보다 먼저 스왑 파일의 블록이 어디인지 `FS_IOC_FIEMAP`으로 묻다가 멈춘다 |
| 3 | `page-cache` | 제어 그룹의 메모리는 프로그램이 쓴 페이지만 센다. 읽고 쓴 파일의 내용은 어느 그룹의 것도 아니다 |
| 2 | `settings` | `/proc/sys`의 값이 없다. 인터페이스의 태그와 콘솔에 보이는 로그의 수준으로, 커널에 따를 것이 없는 값이다 |
| 2 | `ioctls` | `PROCMAP_QUERY`(매핑의 보호와 파일을 알리는 것)와 `FS_IOC_FIEMAP`(파일의 내용이 장치의 어디에 있는지 알리는 것)이 없다 |
| 1 | `ports` | 1024 아래 포트를 누구나 연다. 일부러 그렇다 |
| 1 | `copy-range` | 실행기의 `copy_file_range`가 덧붙이기로 연 파일, 바꿀 수 없는 파일, 겹치는 범위를 거절하지 않는다 |
| 1 | `modules` | 커널 모듈을 올린다 |
| 1 | `untouched-pages` | 페이지를 건드렸는지 모른다. `MLOCK_ONFAULT`가 `mlock`과 같다([주소 공간](address-space.md) 9.5) |
| 1 | `file-pages` | 파일을 매핑한 것은 한 번에 매핑한 만큼이다. 옮겨도 된다고 하지 않으면 `mremap`이 늘리지 못한다 |
| 1 | `block-io` | 파일의 내용은 무엇 위에 있든 메모리에 있다. `/proc/<pid>/io`에 장치에서 읽은 것이 없어 `readahead`가 아낄 것도 없다 |
| 1 | `endless-counters` | 프로세서의 카운터가 모자랄 때까지 하나에 1초씩 연다. 여기서는 모자라지 않아 40초를 넘긴다 |
| 1 | `every-pid` | 있을 수 있는 pid 4194304개를 두 번씩 물어 30초를 넘긴다 |
| 1 | `ptrace` | 기계의 1번 프로세스는 커널의 것이고 프로그램이 아니라 추적할 수 없다 |
| 1 | `long-race` | 경쟁을 40초 넘게 찾는 테스트인데 테스트 하나에 주는 시간이 40초다 |
| 1 | `encryption` | 암호화하는 파일 시스템이 없다. 그렇게 만든 ext4 이미지는 붙지 않는다 |
| 1 | `packet-header` | 패킷 소켓에 virtio 헤더를 붙이는 `PACKET_VNET_HDR`이 없고, 그 옵션을 거절한다 |
| 1 | `mount-expiry` | `umount2(MNT_EXPIRE)`가 표시를 남기지 않아 몇 번을 불러도 `EAGAIN`이다 |

### 3.2 해당 없음

| 수 | 묶음 | 이유 |
| --: | --- | --- |
| 40 | `na-features` | 호출의 일부나 프로토콜, 장치가 없다고 스스로 알아낸다 |
| 39 | `na-architecture` | 다른 아키텍처의 것이다 |
| 33 | `na-options` | 커널 설정(`ltp-kconfig`)에 없는 기능이다 |
| 27 | `na-library` | glibc나 링크하지 않는 라이브러리(libaio, libcap 등)로 쓴 것이다 |
| 20 | `na-filesystems` | xfs, btrfs, hugetlbfs가 있어야 하거나 `/tmp`가 tmpfs가 아니어야 한다 |
| 4 | `na-tools` | 루트에 없는 프로그램을 부른다 |
| 3 | `na-swap` | 스왑이 없다 |
| 2 | `na-settings` | 없는 `/proc/sys` 값을 읽는다 |
| 1 | `na-calls` | 없는 시스템 콜이다 |
| 1 | `shared-writes` | 공유 매핑에 쓴 것은 더럽다고 보이지 않고, 파일을 `read`하면 먼저 파일로 간다. `msync`가 할 일이 남지 않아 시험이 그만둔다 |

견주지 않는 21개 가운데 열둘은 대기가 얼마나 늦게 끝나는지나 두 시각이 얼마나 떨어졌는지를 마이크로초로 재고, 하나(`execve05`)는 프로세스 32개를 10초 안에 띄운다. 셋(`timerfd04`, `waitpid10`, `sendmsg02`)은 `fork`한 프로세스가 정해진 시간 안에 끝나야 하는데 여기서는 그때마다 워커를 띄운다. 하나(`timer_settime01`)는 50ms마다 울리는 타이머를 두 번만 받고 지우는데, 그 사이 50ms를 멈추면 세 번째 시그널을 다음 타이머의 것으로 센다. 하나(`fanotify05`)는 파일 16385개를 만들고 여는 데 40초를 주는데, 한가한 기계에서 10초쯤 걸린다. 셋(`fanotify13`, `landlock04`, `writev03`)은 ext2, ext3, ext4, tmpfs에서 차례로 돌아 바쁜 기계에서 40초를 넘긴다.

## 4. 찾아서 고친 것

처음 돌렸을 때 654개가 통과했다. 그 뒤에 고친 것 가운데 프로그램에 닿는 것은 이렇다.

- **시그널.** `nanosleep`과 `clock_nanosleep`이 `EINTR`일 때 남은 시간을 알린다. `msgsnd`와 `msgrcv`는 `SA_RESTART`여도 다시 시작하지 않고, `accept`와 소켓의 송수신은 다시 시작한다. 스레드 번호로 `rt_sigqueueinfo`를 보낼 수 있고 `tgkill`도 `RLIMIT_SIGPENDING`을 따른다.
- **작업 제어.** 부모가 `fork`한 자식의 프로세스 그룹을 정할 수 있다(`setpgid`). 전에는 늘 `EACCES`였다.
- **System V IPC.** `msgsnd`가 플래그를 엉뚱한 인자에서 읽어 `IPC_NOWAIT`이 듣지 않았다.
- **메모리.** 페이지마다 읽기, 쓰기, 실행 권한을 지킨다([주소 공간](address-space.md) 8절). 권한이 없는 메모리를 받은 호출은 `EFAULT`이고, Linux가 디스크립터나 개수를 먼저 보는 호출은 그것을 먼저 알린다. `MADV_WIPEONFORK`가 있다. `mmap`, `mprotect`, `mremap`, `msync`, `mincore`가 인자를 Linux처럼 살핀다.
- **매핑한 파일.** 매핑한 뒤 짧아진 파일의 페이지는 `SIGBUS`다. 공유 매핑이 늘고 옮겨지고 `remap_file_pages`가 있다. 매핑된 memfd의 `F_SEAL_WRITE`는 `EBUSY`이고, 실행 중인 파일을 쓰거나 쓰고 있는 파일을 실행하면 `ETXTBSY`다. `msync(MS_INVALIDATE)`, `SHM_RND`, `SHM_REMAP`, `/proc/self/pagemap`이 있다([주소 공간](address-space.md) 9절).
- **스케줄링과 `prctl`.** 정책과 우선순위를 자식이 물려받고 `SCHED_RESET_ON_FORK`가 듣는다. 타이머 여유 시간, `PR_SET_THP_DISABLE`, `PR_SET_SECUREBITS`가 있다.
- **타이머.** `CLOCK_REALTIME_ALARM`과 `CLOCK_BOOTTIME_ALARM`이 있다. 기계가 잠들지 않으므로 이름이 같은 보통 시계와 같게 간다.
- **가득 찬 파일 시스템.** 메모리에 있는 파일 시스템에 크기가 있고 넘으면 `ENOSPC`다. 전에는 커널이 죽었다([설계](virtual-kernel.md) 6.3절).
- **파일.** set-group-ID 디렉터리에 만든 것이 그 그룹을 물려받고, `chmod`가 그룹 밖의 사용자에게서 그 비트를 뗀다. `nodev` 마운트의 장치는 열리지 않는다. `/proc`의 파일에 쓰면 커널이 죽던 것을 고쳤다.
- **그 밖.** `mq_notify`의 `SIGEV_THREAD`, `fork`에 준 네임스페이스 플래그, `MSG_OOB`와 `MSG_ERRQUEUE`, `SO_SNDBUFFORCE`, epoll이 epoll을 보는 깊이의 한도, `vmsplice`와 `splice`가 기다리지 말아야 할 때, `ioctl`이 틀린 디스크립터를 먼저 알리는 것이다.
- **소켓.** `SO_RCVTIMEO`와 `SO_SNDTIMEO`가 기다리는 호출을 끝낸다. LTP는 이것을 보지 않아 커널의 시험과 `threads waits`가 본다. 시그널로 끊긴 `connect`를 다시 부르면 하던 연결을 이어 기다린다. 받는 쪽의 큐가 차서 기다리던 유닉스 데이터그램은 받는 소켓이 닫히면 `ECONNREFUSED`다. 전에는 끝없이 잤다(`sendmsg02`). `MSG_MORE`, `TCP_CORK`, 멀티캐스트 그룹, `IPV6_ADDRFORM`, `AF_UNSPEC`으로 끊기가 있다.
- **futex.** 자는 스레드를 커널이 안다. 깨운 수와 옮긴 수가 맞고 `FUTEX_WAIT_BITSET`의 비트를 따른다.
- **네임스페이스.** 사용자, 네트워크, cgroup, 시간 네임스페이스와 `clone`, `clone3`의 `CLONE_NEW*`, 종료 신호, `CLONE_PARENT`가 생겼다. 붙인 `mqueue`는 붙인 쪽의 IPC 네임스페이스를 보이고, 사용자 네임스페이스는 Linux와 같은 깊이까지 들어간다.
- **네트워크.** raw 소켓과 tun 장치, 링크가 바뀐 소식이 생겨 `sendmsg03`, `netns_netlink`, `ioctl03`이 통과한다.
- **마운트.** 디스크립터로 다루는 마운트 호출과 `statmount`, `listmount`가 있고, 마운트가 전파되고(shared, slave, unbindable), `nosymfollow`와 접근 시각의 플래그가 듣고, `pivot_root`가 인자를 Linux처럼 살핀다. overlayfs가 있다([가상 커널](virtual-kernel.md)).
- **설정.** `/proc/sys`의 한도를 root가 바꾸면 그때부터 듣는다.
- **새로 있는 것.** `kcmp`, `cachestat`, `fchmodat2`, `file_getattr`과 `file_setattr`, `vhangup`, 파일의 속성 플래그, 임대, `SCHED_DEADLINE`, `F_SETSIG`와 `F_SETOWN_EX`, `mlock`의 셈(`VmLck`, `RLIMIT_MEMLOCK`)과 `/proc/self/smaps`, `ru_maxrss`, 대기 중에 쌓이는 타이머의 넘침이다.

`nftw01`은 C 라이브러리의 차이다. glibc의 `nftw`는 지나온 파일을 모두 기억해 심볼릭 링크로 다시 만난 파일을 알리지 않고, musl은 들어가 있는 디렉터리만 기억한다.

커널에서 고친 것의 시험은 `crates/system-core/tests`(`conformance.rs`, `socket_waits.rs`, `settings.rs`, `fileattr.rs`, `leases.rs` 등)에, 실행기에서 고친 것의 일부는 `threads calls`와 `threads waits`(`tests/fixtures/elf/threads.c`)에 있다.
