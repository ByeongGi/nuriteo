# gVisor의 시스템 콜 테스트

경쟁, 오류 코드, 경계 값처럼 커널을 다시 구현할 때 틀리기 쉬운 것을 gVisor의 시스템 콜 테스트(`test/syscalls/linux`)로 재는 방법과 그 결과를 적는다. [Linux Test Project](ltp.md)와 같은 커널과 실행기를 재지만, 이 테스트는 다른 재구현 커널이 Linux와 견주려고 쓴 것이라 겨누는 곳이 다르다.

## 1. 빌드와 실행

```
pnpm build:kernel-wasm
pnpm build:elf-fixtures
pnpm build:gvisor      # tooling/elf/gvisor.ts
pnpm test:gvisor       # packages/process-runtime/test/gvisor.test.ts
```

- **빌드.** gVisor의 커밋 하나와 gVisor의 `MODULE.bazel`이 고른 googletest, abseil의 릴리스를 받아 sha256을 확인하고, zig의 C++ 컴파일러로 riscv64 musl 정적 프로그램을 만든다. Bazel은 쓰지 않는다. 테스트가 무엇으로 이루어지는지는 gVisor의 BUILD 파일에서 읽는다. riscv64로 빌드하는 테스트가 261개이고 260개를 만든다. 남은 `rseq_test`는 x86-64나 arm64의 어셈블리로 쓴 프로그램을 실행한다(`NOT_BUILT`).
- **소스를 얼마나 바꾸는가.** 무엇을 시험하는지는 바꾸지 않는다. musl에 선언이 없는 것은 `tooling/elf/gvisor-shim`의 헤더가 채운다. `glibc.h`(glibc에만 있는 매크로와 함수), `sys/prctl.h`, `sys/sysinfo.h`, `net/if.h`, `net/if_arp.h`, `netinet/if_ether.h`, `netpacket/packet.h`(커널 헤더와 musl 헤더가 겹치는 것), 그리고 Bazel과 벤치마크 라이브러리를 대신하는 `tools/cpp/runfiles/runfiles.h`, `benchmark/benchmark.h`다. 아키텍처를 알아야 하는 소스 다섯(`fault.cc`, `pidfd_test.cc`, `vdso_clock_gettime.cc`, `seccomp.cc`, `exec_binary.cc`)과 감사 아키텍처 번호를 쓰는 소스에는 riscv64의 갈래를 더한다(`tooling/elf/gvisor-ports.ts`). 레지스터의 자리와 호출 명령, 기계어로 적힌 작은 프로그램이다.
- **환경.** 프로그램마다 기계를 새로 부팅해 root로 돌린다. 프로그램 하나에 케이스가 여럿이다. 케이스가 프로그램을 끝내거나 멈추거나 커널을 죽이면 실패로 적고, 남은 케이스는 새 기계에서 돌린다. 실패만 한 케이스는 혼자 한 번 더 돌린다. 앞 케이스가 남긴 것 때문에 실패했을 수 있어서다.
- **결과.** googletest가 알리는 대로 통과, 해당 없음(`GTEST_SKIP`), 실패다. 통과하지 않은 케이스의 출력은 `target/gvisor-results.json`에 남는다.
- **골라 돌리기.** `GVISOR=<정규식>`은 프로그램을, `GVISOR_CASES=<googletest 필터>`는 그 안의 케이스를 고른다. 고르면 목록과 견주지 않는다. `GVISOR_MACHINES`는 한꺼번에 돌리는 기계 수, `GVISOR_CASE_MS`는 케이스 하나에 주는 시간(60초)이다.

처음 빌드에 몇 분이 걸리고, 전체는 기계 여섯 대로 25분쯤 걸린다. **CI는 이것을 돌리지 않는다.** 통합 작업에 그만한 시간이 없다. 시스템 콜을 바꾼 사람이 그 이름의 프로그램을 돌리고, 크게 바꾸었으면 전체를 돌린다.

## 2. 목록과 규칙

`packages/process-runtime/test/gvisor-failures.json`에 통과하지 않는 케이스가 이유와 함께 있다. 규칙은 LTP의 목록과 같다. `failures`, `notApplicable`, `unsteady`가 있고, 열쇠는 `<프로그램>:<묶음>.<케이스>`이며 `*`는 무엇이든 된다. 목록과 다르게 끝난 케이스가 있거나 목록에 없는 케이스가 적혀 있으면 시험이 실패한다. 고친 케이스는 목록에서 뺀다.

## 3. 결과

| | 케이스 |
| --- | --: |
| 돌린 것(프로그램 260개) | 15723 |
| 통과 | 13921 |
| 해당 없음 | 779 |
| 실패 | 1012 |
| 견주지 않음 | 11 |

해당 없는 것을 빼면 14944개 가운데 13921개(93%)가 통과한다. 처음 돌렸을 때는 11130개가 통과하고 3179개가 실패했으며 33개가 멈췄다. 커널이 죽은 일은 없었다.

### 3.1 실패

| 수 | 묶음 | 이유 |
| --: | --- | --- |
| 267 | `netfilter` | netlink의 nftables와 iptables 옵션에 없는 식, 체인, 오류다 |
| 112 | `time-wait` | 끝난 연결이 포트를 붙들지 않는다. TIME_WAIT가 없고, 소켓이 닫히면 포트도 빈다 |
| 98 | `posix-acl` | tmpfs에 접근 제어 목록이 없다. 파일에는 모드만 있다 |
| 90 | `packet-sockets` | `AF_PACKET` 소켓이 없다 |
| 44 | `defer-accept` | `TCP_DEFER_ACCEPT`를 받아 두기만 한다. 데이터가 없는 연결도 `accept`가 준다 |
| 42 | `netlink-route` | rtnetlink의 링크와 주소 그룹, 경로의 종류, 잘못된 요청의 오류다 |
| 32 | `c-library` | 커널이 아니라 C 라이브러리(zig의 musl)의 답이다. `O_PATH` 디스크립터의 `fchown`, 없는 `sched_*`, `brk`, 주소를 내림하는 `mprotect`, 스레드를 만드는 `clone`을 거절하는 것, 시그널 뒤에 다시 시작하는 `sigtimedwait`, 남은 시간을 쓰지 않는 `select` |
| 28 | `landlock-order` | Landlock의 두 오류 가운데 먼저 말하는 것, 그리고 이름이 없는 파일(memfd, 메시지 큐, `TIOCGPTPEER`의 터미널)의 규칙이다 |
| 26 | `mount-details` | 어디에도 없는 트리로 옮기는 마운트, 사용자 네임스페이스가 걷을 수 없는 마운트와 지울 수 없는 플래그, 네임스페이스 파일의 마운트다 |
| 26 | `proc-net` | `/proc/net`의 `snmp`, `netstat`, `igmp`, `igmp6`, `if_inet6`과 `/proc/sys/net`의 TCP 설정 몇 개가 없고, 네트워크 네임스페이스의 설정을 누가 쓰는지가 다르다 |
| 23 | `socket-details` | 보낸 뒤에 이름을 얻은 소켓의 주소, 멀티캐스트 옵션의 오류 순서, `MSG_ERRQUEUE`, 서브넷 브로드캐스트 같은 소켓의 작은 차이다 |
| 23 | `single-differences` | 하나씩인 차이다. 목록 파일에 적었다 |
| 18 | `cgroup-details` | cgroup v2에서 지운 그룹과 꺼진 컨트롤러의 파일이 내는 오류, 트리 전체의 `pids`, 부모에게 세는 메모리다 |
| 16 | `clone-kinds` | 스레드가 아닌 프로세스끼리 메모리를 나누는 `clone`(`CLONE_VM`)이 없다 |
| 13 | `landlock-overlay` | overlay의 층을 마운트한 프로세스의 권한으로 열지 않으므로 그 프로세스의 Landlock 도메인도 묻지 않는다 |
| 12 | `numa` | NUMA 메모리 정책이 없다. 노드가 하나다 |
| 11 | `maps-details` | `/proc/<pid>/maps`와 `smaps`, `mincore`다. 페이지를 내용으로 세고, 이웃한 매핑을 한 줄로 보이며, 공유 익명 메모리를 가려 적지 않는다 |
| 10 | `pty-details` | devpts의 마운트 옵션이 정하는 모드와 따로 있는 인스턴스, `TIOCGPTPEER`로 얻는 제어 터미널이다 |
| 10 | `tcp-details` | 자기 자신에게 잇는 TCP 소켓과 `TCP_INFO`가 알리는 세그먼트 크기가 없다 |
| 9 | `elf-details` | Linux가 실행해서 오류를 일으키게 두는 ELF 파일을 적재기가 거절한다. 실행만 되는 프로그램의 메모리를 추적자에게 숨기지 않는다 |
| 9 | `mremap-details` | 0바이트의 `mremap`(공유 매핑을 둘로 만드는 것), 매핑 여럿에 걸친 것, 잠근 메모리의 한도다 |
| 9 | `proc-details` | `/proc`에 만들거나 지울 때의 오류, 끝난 프로세스의 파일, 보조 벡터의 vDSO와 플랫폼 이름이다 |
| 8 | `aio-details` | 몇 바이트 뒤에 오류가 나는 `io_submit`과 매핑으로 보이는 고리다 |
| 8 | `overlay-details` | 위층이 없는 overlay가 `EROFS` 대신 `EACCES`를 내고, 층 아래의 잠긴 마운트와 묶을 수 없는 마운트를 거절하지 않는다 |
| 7 | `limits` | 더 낮은 한도다. 세마포어 묶음 하나에 256개, 2^53까지의 오프셋, 6 TiB의 주소 공간, 호스트 프로세스가 줄 수 있는 스레드 수 |
| 7 | `raw-sockets` | IPv6 raw 소켓의 `IPV6_CHECKSUM`과 수신 버퍼, 오류 몇 개다 |
| 7 | `netdevice` | 인터페이스 ioctl의 세부다. 루프백의 플래그, `ethtool`의 시각 정보, `ifreq`에서 그대로 두는 바이트 |
| 7 | `tun` | tun 장치의 플래그와 머리가 붙은 프레임의 크기다 |
| 6 | `ptrace-details` | `PTRACE_O_SUSPEND_SECCOMP`와 `PTRACE_GETSIGMASK`가 없고, 다른 스레드의 `execve`가 끝낸 스레드의 종료 정지가 다르다 |
| 6 | `sysfs` | `/sys`에 프로세서의 배치와 `/sys/kernel`이 없다 |
| 4 | `inotify-details` | inotify의 감시가 이름이 여럿인 파일이 아니라 이름 하나의 것이고, 이름을 잃은 파일도 계속 알린다 |
| 4 | `atomic-lookup` | 경쟁 때문에 `openat2`가 `EAGAIN`을 내기를 기다린다. 여기서는 경로를 한 번에 풀어 경쟁이 없다 |
| 4 | `seccomp-restart` | 멈췄다 다시 시작하는 호출을 필터에 `restart_syscall`로 보이지 않는다 |
| 4 | `socket-filters` | TCP 소켓의 `SO_ATTACH_FILTER`와 그 권한 오류다 |
| 3 | `fuse-details` | 마운트 전에 건 epoll, `fallocate` 뒤의 크기, 없다고 아는 이름, 실패하는 서버 위의 overlay다 |
| 3 | `fork-advice` | 자식이 `MADV_DONTFORK`를 따르지 않는다 |
| 2 | `io-uring-details` | io_uring 색인 배열의 자리와 틀린 우선순위의 오류다 |
| 2 | `helper` | 시스템 콜 테스트 밖의 프로그램이라 빌드하지 않은 것을 실행한다 |
| 2 | `wait-nothread` | `__WNOTHREAD`를 따르지 않는다. 스레드가 모든 스레드의 자식을 기다린다 |

견주지 않는 `unsteady-races`는 프로세스나 스레드를 수백에서 수천 개 만들며 경쟁시킨다. 하나하나가 호스트의 워커라 쉬는 기계에서는 통과하고 바쁜 기계에서는 몇 분이 걸린다. musl의 `fork`는 한 번에 하나씩만 하므로 시간은 수에 비례한다. 멈춘 것이 아님은 시간을 15분 주어 확인했다. `sigstop_test`의 `SIGCONTAbortsSIGSTOP` 하나는 바쁜 기계에서 15분에도 끝나지 않아, 같은 프로그램을 스레드와 반복의 수를 줄여 돌려서 모두 끝나는 것을 보았다.

### 3.2 해당 없음

`na-runner`는 실패로 끝나지만 커널이 답할 수 있는 것이 아니라 여기에 센다.

| 수 | 묶음 | 이유 |
| --: | --- | --- |
| 184 | `na-gvisor` | gVisor에서만, 또는 gVisor의 어떤 플랫폼에서만 뜻이 있다 |
| 143 | `na-parameters` | 주어진 소켓이나 파일의 종류에 해당하지 않는다 |
| 140 | `na-hostinet` | 호스트의 네트워크 스택을 써야 한다 |
| 113 | `na-options` | 이 커널에 없는 설정이 있어야 한다. 큰 소켓 버퍼, kcov, `MSG_COPY`, 익명 메모리의 이름, Yama, ping 소켓이다 |
| 72 | `na-runner` | gVisor의 테스트 실행기가 상자 밖에서 주는 서버, 소켓, 파이프, 터미널이 있어야 한다 |
| 59 | `na-cgroup1` | cgroup v1이 있어야 한다 |
| 44 | `na-kernel` | 더 새롭거나 더 낡은 커널, 더 새로운 Landlock이 있어야 한다 |
| 21 | `na-groups` | 그룹이 여럿인 사용자가 있어야 한다 |
| 3 | `na-restore` | 상자를 저장했다가 되살려야 한다 |

## 4. 찾아서 고친 것

- **프로세스와 스레드.** nice 값과 I/O 우선순위, 자격, 부모가 죽을 때의 시그널은 스레드의 것이다. `vfork`는 자식을 기다린다. 거둔 프로세스의 pidfd는 `POLLHUP`을 알린다. 기다린 자식이 쓴 메모리가 `ru_maxrss`에 있다. 스택은 `RLIMIT_STACK`까지 자란다. `execve`는 머리나 인터프리터가 없는 프로그램을 옛 프로그램이 아직 들을 수 있을 때 거절하고, UTF-8이 아닌 인자를 그대로 넘긴다.
- **메모리.** 공유 매핑은 다른 프로세스가 파일에 쓴 것을 본다. `noexec` 마운트의 파일은 실행할 수 있게 매핑되지 않는다. 뮤텍스를 가진 채 끝난 스레드는 기다리는 쪽을 깨운다.
- **소켓.** `getsockopt`, `getsockname`, `accept`는 알린 길이를 넘어 쓰지 않는다. 데이터그램 하나가 `IP_PKTINFO`, `IP_TTL`, `IP_TOS`를 따로 정한다. `IP_RECVTTL` 같은 것은 받을 때의 옵션을 따른다. 포트를 나누고 다시 쓰는 규칙이 Linux와 같다. raw 소켓은 UDP 소켓과 같은 것을 듣고, 준 것을 그대로 보낸다. `/proc/net`에 UDP와 raw, Unix 소켓이 있다.
- **파일과 마운트.** 하드 링크를 보호한다(`protected_hardlinks`). 마운트 네임스페이스 하나에 마운트가 10만 개까지다. 마운트 수만 개를 만들고 걷는 데 걸리는 시간이 수의 제곱으로 늘지 않는다. `noexec` 마운트의 파일에 `access(X_OK)`는 `EACCES`다. FUSE 마운트를 누가 쓰는지는 실효 사용자로 정하고 `setfsuid`로 정하지 않는다.
- **격리.** Landlock 도메인은 마운트를 바꾸지 못하고, 밖의 프로세스를 추적하거나 메모리를 읽지 못하며, 지운 디렉터리의 규칙도 지킨다. `SECCOMP_FILTER_FLAG_TSYNC`는 `no_new_privs`도 퍼뜨린다. 얼린 제어 그룹에 태어난 프로세스는 얼어 있다.
