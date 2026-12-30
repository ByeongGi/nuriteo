# 프로그램의 주소 공간

riscv64 리눅스 프로그램(`virtual-kernel-g4.md`)이 메모리를 얼마나 가질 수 있는지, 그 크기가 무엇을 쓰는지, 4 GiB를 넘길 수 있는지를 적는다. 2026년 12월 30일에 조사하고 쟀다.

## 1. 결정

- **모든 프로그램이 4080 MiB까지 쓴다.** 요청하지 않아도 된다. wasm32 메모리의 한도 4 GiB에서 에뮬레이터의 몫을 뺀 크기다. `NURITEO_ADDRESS_SPACE=<MiB>`는 더 작은 한도를 줄 때 쓴다(64부터).
- **메모리는 384 MiB로 시작하고 매핑한 만큼 자란다.** 전에는 모든 프로세스가 1 GiB로 시작했다. Windows에서 엔진이 커밋하는 양이 전보다 줄어든다.
- **memory64는 지금 하지 않는다.** 4 GiB를 넘게 쓰는 프로그램이 실제로 필요해질 때 다시 본다(5절).

## 2. 크기가 드는 것

wasm 메모리에는 크기가 둘 있다. 엔진은 `maximum`을 주소로 예약하고 `initial`을 쓸 수 있게 만든다.

### 예약

V8은 신호 처리기로 경계를 검사하는 64비트 플랫폼에서 wasm32 메모리마다 8 GiB를 예약한다. `maximum`과 상관없다([`backing-store.cc`][v8-bs]의 `GetReservationSize`, `kFullGuardSize32`). 예약은 V8 샌드박스 안에 있고 그 크기는 데스크톱에서 1 TiB, Android에서 128 GiB다([`v8-internal.h`][v8-internal]의 `kSandboxSizeLog2`). 그래서 탭 하나가 가질 수 있는 메모리의 수는 크기가 아니라 개수로 정해진다. 에뮬레이터 메모리의 `maximum`은 전부터 4 GiB였으므로 이번 변경이 예약을 늘리지 않는다.

### 커밋

macOS와 Linux에서 V8은 `initial`만큼을 `mprotect`로 열 뿐이고 페이지는 건드릴 때 생긴다. Windows는 다르다.

- V8은 메모리를 `kNoAccess`로 예약한 뒤 `initial`만큼 `SetPermissions(kReadWrite)`를 부른다([`backing-store.cc`][v8-bs]의 `TryAllocateAndPartiallyCommitMemory`). Windows에서 그것은 `VirtualAlloc(…, MEM_COMMIT, …)`이다([`platform-win32.cc`][v8-win]의 `OS::SetPermissions`). `memory.grow`도 같은 길로 늘어난 만큼 커밋한다(`GrowWasmMemoryInPlace`).
- SpiderMonkey도 `MEM_RESERVE`로 잡고 처음 크기를 `MEM_COMMIT`한다([`ArrayBufferObject.cpp`][sm-abo]의 `MapBufferMemory`).
- `MEM_COMMIT`은 메모리와 페이징 파일을 합한 양에서 그만큼을 떼어 둔다. 물리 페이지는 건드릴 때 생기지만 떼어 둔 양은 바로 줄어든다([VirtualAlloc][va]).
- Chrome은 Windows의 렌더러가 커밋할 수 있는 양을 작업 개체로 제한한다. 지금 값은 1 TiB여서 먼저 닿는 것은 기계 전체의 커밋 한도다([`sandbox_win.cc`][cr-sandbox]의 `GetJobMemoryLimit`).
- WebKit은 메모리의 지금 크기를 더해 자기 한도와 견준다([`BufferMemoryHandle.cpp`][wk-bmh]의 `m_physicalBytes`). 쓰지 않은 크기도 센다.

이것이 지난번에 재지 못해 남겨 둔 질문의 답이다. **Windows의 브라우저는 처음 크기를 커밋으로 센다.** 3840 MiB를 `initial`로 주면 프로세스 여덟의 파이프라인이 30 GiB를 커밋한다. 전의 기본값 1 GiB도 8 GiB를 커밋했다. 그래서 큰 크기를 `initial`로 주지 않고 자라게 했다.

| 프로세스 8개가 뜬 때 Windows의 커밋(소스에서 계산) | 양 |
| --- | --- |
| 전의 기본값, 1 GiB | 8 GiB |
| 3840 MiB를 처음부터 줄 때 | 30 GiB |
| 지금, 384 MiB로 시작 | 3 GiB |

Windows 기계에서 직접 재지는 않았다. 위 표는 소스가 하는 일을 곱한 것이다.

## 3. 자라는 방법

```
wasm 메모리 (maximum 4 GiB)
┌────────────┬──────────┬───────────────┬────────┬──────────────────┬ ─ ─ ─ ─ ─ ─ ─ ┐
│ 에뮬레이터  │ 프로그램  │ 힙의 자리      │ 스택    │ mmap 구간 →       │  아직 없음
│ 코드의 표   │          │ 256 MiB       │ 8 MiB  │                  │  한도까지 자란다
└────────────┴──────────┴───────────────┴────────┴──────────────────┴ ─ ─ ─ ─ ─ ─ ─ ┘
             ▲ 게스트 주소 0                                        ▲ Machine.size     ▲ Machine.limit
```

- **`Machine.grow`(`elf/machine.ts`).** `mmap`, `brk`, `mremap`과 `mprotect`가 지금 크기 너머를 쓰게 되면 주소 공간의 잠금을 쥔 채 메모리를 늘린다. 필요한 만큼과 지금의 두 배 가운데 큰 쪽으로 늘리므로 한도까지 몇 번이면 닿는다. 두 배를 거절당하면 필요한 만큼만 청한다.
- **예약은 늘리지 않는다.** `PROT_NONE` 매핑은 주소만 갖는다. `mprotect`가 접근을 줄 때 거기까지 늘린다. JVM이나 Go가 수 GiB를 예약해도 뒤쪽을 쓰기 전에는 커밋이 없다. wasm 메모리는 앞에서부터 이어져 자라므로, 예약 뒤에 놓인 매핑을 쓰면 예약한 구간도 함께 커밋된다.
- **스택이 맨 위에 있지 않다.** 메모리가 앞에서부터 이어지므로 스택이 맨 위에 있으면 처음부터 전부가 있어야 한다. 스택은 힙의 자리 바로 뒤에 있고 `mmap`이 그 위로 자란다. Linux의 배치와 다르지만 프로그램은 `/proc/self/maps`와 `AT_*`로 배치를 알고, 아래 6절의 프로그램이 모두 돈다.
- **에뮬레이터의 표가 앞에 있다.** 전에는 게스트 공간 뒤에 있어서 메모리가 자랄 수 없었다.
- **크기는 에뮬레이터가 쥔다.** 모든 스레드의 인터프리터가 접근할 때마다 읽는 워드 하나(`rv_resize`)이고 실행기도 그것을 읽는다. 인터프리터는 원자 명령이 아닌 로드로 읽으므로(4절) 다른 스레드가 방금 늘린 크기를 놓칠 수 있다. 매핑된 페이지에서 폴트가 나면 실행기가 주소 공간의 잠금을 거친 뒤 그 명령을 한 번 더 돌리고, 다시 폴트일 때 `SIGSEGV`를 보낸다. 번역된 코드에는 번역할 때의 크기가 상수로 들어 있다. 그 너머의 접근은 인터프리터가 맡고, 메모리가 자라면 번역을 버려 새 크기로 다시 만든다.
- **다른 스레드의 `memory.buffer`는 잠깐 옛것이다.** 한 스레드가 메모리를 늘리면 V8은 다른 스레드에 인터럽트로 알린다. 두 워커가 2만 번 주고받게 했더니 31번은 늘어난 뒤에도 옛 길이가 보였다. `memory.grow(0)`을 부르면 곧바로 새것이 되고 예외가 없었다. 그래서 실행기는 워드의 크기보다 버퍼가 짧으면 0만큼 늘려 새것을 받는다(`Machine.#buffer`).
- **지금 크기 너머는 폴트다.** 매핑하지 않은 주소가 그 안에 있으면 전처럼 0으로 읽히지만, 너머는 `SIGSEGV`다.

**거절.** 엔진이 예약을 거절하면 `maximum`을 반씩 줄여 64 MiB까지 청하고, 받은 만큼이 프로그램의 한도다. 처음 크기를 거절하면 프로그램이 필요로 하는 만큼만 늘리고, 힙의 자리도 64 MiB나 16 MiB로 줄인다. 도는 중에 거절하면 `mmap`, `brk`, `mprotect`가 `ENOMEM`이고 있던 것은 그대로다. `fork`의 자식이 부모만큼 받지 못하면 자식은 메모리가 모자라 죽은 것처럼 `SIGKILL`로 끝난다.

## 4. 잰 것

Apple Silicon(코어 10, 24 GB), macOS 27.3, Node 26.15.1(V8 14.6), Chrome 159.0.8154.113.

**메모리만.** `new WebAssembly.Memory({ shared: true })`를 반복해서 만들고, 거절당하거나 400개가 될 때까지 쥔다.

| `initial`, `maximum` | 만드는 시간(Node, 30회 중앙값) | RSS 증가 | Chrome 탭 하나에 뜨는 수 |
| --- | --- | --- | --- |
| 64 KiB, 4 GiB | 0.01 ms | 0 | 125 |
| 384 MiB, 4 GiB | 0.03 ms | 0 | 125 |
| 1 GiB, 4 GiB | 0.08 ms | 0 | 125 |
| 3840 MiB, 4 GiB | 1.07 ms | 0 | 125 |
| 384 MiB, 384 MiB | 0.03 ms | 0 | 125 |
| memory64, 64 KiB, 16 GiB | | | 62 |

1 TiB를 8 GiB로 나누면 128이므로 125는 샌드박스를 거의 다 채운 수로 보인다. 2절의 소스가 말하는 대로 크기와 상관이 없다. Node에서는 400개를 모두 만들었다.

**프로세스.** Alpine의 정적 busybox 셸로 네 가지 일을 시킨다. 한 번 잴 때마다 새 Node에서 커널을 부팅하고, 세 가지를 번갈아 순서를 뒤집어 가며 9번 돌린 중앙값이다. CPU 시간은 Node 프로세스 전체의 것이고, RSS는 5 ms마다 본 최댓값이다. 다른 일이 도는 기계(부하 평균 20~35)에서 재서 벽시계 시간은 흔들린다. 괄호는 최솟값과 최댓값이다.

| 일 | | 전, 1 GiB | 전, 3840 MiB | 지금 |
| --- | --- | --- | --- | --- |
| 셸이 명령 하나 | CPU ms | 424 (405–465) | 443 (419–454) | 425 (398–441) |
| | 벽시계 ms | 137 (105–199) | 139 (117–215) | 132 (118–209) |
| | 최대 RSS MiB | 293 | 284 | 291 |
| 명령 8개의 파이프라인 | CPU ms | 2236 (2199–2294) | 2282 (2244–2358) | 2190 (2063–2215) |
| | 벽시계 ms | 742 (387–1061) | 802 (417–1305) | 816 (379–1075) |
| | 최대 RSS MiB | 371 | 343 | 365 |
| `fork` 60번 | CPU ms | 8479 (8256–8630) | 8504 (8346–8808) | 8000 (7985–8111) |
| | 벽시계 ms | 4417 (3819–5310) | 4283 (3447–5884) | 4196 (2826–6186) |
| | 최대 RSS MiB | 343 | 304 | 320 |
| 8개가 함께 살아 있는 1초 | CPU ms | 2335 (2174–2365) | 2291 (2180–2375) | 2168 (2031–2247) |
| | 최대 RSS MiB | 478 | 448 | 455 |

macOS에서는 크기가 RSS에도 뜨는 시간에도 드러나지 않는다. 3840 MiB를 처음부터 주어도 이 기계에서는 값이 없다. 커밋을 세는 Windows가 결정을 갈랐다.

**인터프리터.** 크기가 상수에서 스레드가 함께 보는 워드로 바뀌었다. 전, 원자 로드, 보통 로드의 에뮬레이터 셋으로 1 MiB를 도는 고리를 번갈아 60번 돌리고 스레드 CPU 시간의 최솟값을 견주었다. 부하가 있는 기계에서 가장 덜 흔들리는 값이다. 접근 하나가 순차 로드에서 10.69, 11.20, 10.69 ns, 순차 스토어에서 10.44, 10.94, 10.44 ns였고 세 번 모두 같았다. 원자 로드는 약 5%를 쓰고 보통 로드는 값이 없어서 보통 로드로 읽는다. 무작위 로드는 측정마다 흔들려 차이를 가리지 못했다.

## 5. memory64

게스트의 메모리를 64비트 주소를 쓰는 wasm 메모리(memory64)에 두면 4 GiB를 넘길 수 있는지 조사했다.

**할 수 있다. 그래도 16 GiB까지다.** JS API 명세가 64비트 메모리를 262,144페이지(16 GiB)로 제한한다([명세 8절][js-limits]).

### 지원

| | memory64 | multi-memory | 출처 |
| --- | --- | --- | --- |
| Chrome | 133 | 120 | [webassembly.org][features], [MDN BCD][bcd] |
| Firefox | 134 | 125 | 같음 |
| Safari | 27.3 | 없음 | 같음 |
| Node.js | 24 | 22 | 같음 |

제안은 2025년 7월에 끝나 WebAssembly 3.0에 들어갔다([끝난 제안][finished]). 이 저장소가 쓰는 Node 26.15.1과 Chrome 159는 공유 memory64 메모리를 만들고 그 위의 로드와 스토어를 돌린다(아래에서 직접 쟀다). Firefox와 Safari에서는 돌려 보지 않았다.

### 속도

wasm32는 주소가 32비트라 엔진이 닿을 수 있는 범위를 모두 예약하고 검사를 없앤다. 64비트에서는 그럴 수 없다. Mozilla는 이 때문에 프로그램에 따라 10%에서 두 배 넘게까지 느려진다고 적는다([SpiderMonkey 블로그][sm-blog]). V8은 16 GiB를 예약하고 주소를 상수 하나와 견주는 것만 남긴다([`turboshaft-graph-interface.cc`][v8-ts]의 `BoundsCheckMem`, `--wasm-memory64-trap-handling`).

우리의 번역기는 엔진과 별개로 접근마다 주소를 검사한다. 폴트를 인터프리터에 넘겨야 하기 때문이다. 그래서 검사가 없는 루프와 번역기처럼 검사하는 루프를 둘 다 쟀다. 8바이트 접근 하나의 시간(ns)이다.

손으로 조립한 모듈이고 메모리는 둘 다 공유 메모리다. Node는 스레드 CPU 시간이고 15번 번갈아 잰 중앙값을 세 번 얻어 그 가운데 값을 적었다. Chrome은 `performance.now()`로 한 번 잰 15번의 중앙값이다. 순차는 1 MiB, 무작위는 64 MiB 안을 돈다.

| 접근 | 검사 | Node wasm32 | Node memory64 | Chrome wasm32 | Chrome memory64 |
| --- | --- | --- | --- | --- | --- |
| 순차 로드 | 없음 | 0.41 | 0.38 | 0.33 | 0.32 |
| | 번역기처럼 | 0.47 | 0.55 | 0.37 | 0.42 |
| 순차 스토어 | 없음 | 0.36 | 0.36 | 0.31 | 0.32 |
| | 번역기처럼 | 0.44 | 0.48 | 0.35 | 0.45 |
| 무작위 로드 | 없음 | 4.56 | 5.28 | 3.78 | 3.94 |
| | 번역기처럼 | 5.38 | 5.31 | 4.58 | 4.77 |
| 무작위 스토어 | 없음 | 5.87 | 5.88 | 6.10 | 5.84 |
| | 번역기처럼 | 5.89 | 5.98 | 5.86 | 6.09 |

엔진의 검사는 우리의 검사와 합쳐지지 않는다. 번역기처럼 검사하는 순차 루프는 memory64에서 Node가 10~16%, Chrome이 16~27% 느렸다. 무작위 접근은 캐시를 놓치는 시간이 커서 차이가 측정의 흔들림 안에 있다. V8이 아닌 엔진은 검사를 더 하므로 더 느릴 수 있다. 인터프리터를 wasm64로 컴파일해 재지는 않았다.

### 바꿀 것

- **에뮬레이터(`crates/rv64-emu`).** 메모리를 포인터로 다루므로 wasm64로 컴파일하거나, 게스트 메모리를 에뮬레이터 밖의 두 번째 메모리로 빼야 한다. `wasm64-unknown-unknown`은 Tier 3이라 미리 빌드한 표준 라이브러리가 없다([rustc 문서][rust-tiers]). nightly와 `-Zbuild-std`가 필요한데 이 저장소는 stable로 고정돼 있다. 메모리를 밖으로 빼면 인터프리터의 접근마다 가져온 함수를 부른다. 공유 메모리가 전에 그 방식이었고 약 열 배 느렸다(`shared-memory.md`).
- **번역기(`elf/jit.ts`).** 주소를 `i32.wrap_i64`로 줄이는 곳을 없애고, 가져오는 메모리를 64비트로 적고, 표와 레지스터의 주소를 `i64`로 만든다. 게스트 주소는 이미 `i64` 지역 변수에 있으므로 로드와 스토어는 오히려 단순해진다.
- **호스트(`packages/process-runtime/src/elf/`).** 주소는 JS 숫자라 2^53까지 정확하다. 32비트로 적는 곳을 넓혀야 한다. 주소 공간의 구간(`space.ts`의 `Uint32Array`), `fork`가 보내는 구간과 길이(`fork.ts`), 공유 파일 매핑의 표(`shared.ts`), 포인터 인자의 검사(`host.ts`의 `near`, `ptr`, `address`), futex의 색인이다. `memory.grow`와 크기는 `BigInt`를 받는다. 공유 창은 2^36에 있어 16 GiB와 겹치지 않는다.
- **`packages/browser-host`.** `cpu-emulator.ts`가 메모리 가져오기의 한도를 읽고 고치는 곳이 64비트 플래그를 알아야 한다. memory64가 없는 엔진을 위해 에뮬레이터를 두 벌 두거나 wasm32로 돌아가는 길이 필요하다.
- **공유 메모리와 `fork`.** 공유 memory64는 동작한다. 번역된 코드가 공유 아레나를 둘째 메모리로 가져오더라도 multi-memory는 메모리마다 주소 크기가 달라도 된다. `fork`는 0이 아닌 페이지를 모두 복사하므로 4 GiB를 넘게 쓰는 프로세스의 `fork`는 그만큼을 복사하고 두 배를 쓴다. 쓸 때 복사하는 방법이 wasm에 없다.

### 결론

**지금은 하지 않는다.**

- 얻는 것이 적다. 지금 도는 프로그램 가운데 4 GiB에 막힌 것은 주소를 크게 예약하기만 하는 경우(InnoDB의 `innodb_buffer_pool_size_max`)이고 설정으로 줄일 수 있다. 4 GiB를 정말 쓰는 프로그램은 탭의 메모리와 `fork`의 복사 때문에 어차피 어렵다.
- 모든 프로그램이 값을 치른다. 접근이 느려지고, Chrome에서 뜰 수 있는 프로세스가 125개에서 62개로 준다.
- 도구가 준비되지 않았다. Rust의 wasm64가 Tier 3이다.

다시 볼 때는 다음 가운데 둘이 맞을 때다. 4 GiB보다 많은 메모리를 실제로 쓰는 프로그램이 목표가 된다. Rust의 wasm64가 Tier 2가 되어 stable로 빌드된다. 그때도 기본은 wasm32로 두고, 큰 주소 공간을 청한 프로그램만 64비트 에뮬레이터로 돌리는 것이 맞다. 두 에뮬레이터는 같은 소스에서 나온다.

예약만 큰 프로그램에는 더 싼 길이 있다. `PROT_NONE` 예약은 메모리가 필요 없으므로 wasm 메모리 밖의 주소를 줄 수 있다. 접근을 줄 때 메모리가 없으면 `ENOMEM`이 된다. 하지 않았다.

## 6. 시험

- `packages/process-runtime/test/elf-space.test.ts`가 예약이 메모리를 늘리지 않는 것, 한도까지 자라는 것, 예약과 커밋을 거절하는 엔진에서 프로그램이 덜 받는 것을 본다. `WebAssembly.Memory`를 거절하는 것으로 바꿔 끼운다.
- `threads farmem`이 256 MiB씩 2 GiB를 매핑하고 64 MiB마다 한 페이지를 쓴다. 메모리가 자라기 전부터 있던 스레드가 로드, 스토어, 원자 명령, 시스템 콜로 곧바로 쓰고, `fork`한 자식이 다 보고, `RLIMIT_AS`가 그 위에서도 막는지 본다. Node와 Chrome에서 돌고, CI에서 Linux의 출력과 견준다.
- `threads highmem`이 기본값으로 돈다. 2.5 GiB를 예약해 조금씩 쓰고, 3 GiB를 한 덩이로 예약한다.
- Go, OpenJDK, Rust 도구가 `NURITEO_ADDRESS_SPACE` 없이 돈다.

## 7. 남은 것

- Windows에서 직접 재지 않았다. 커밋은 소스와 문서로 확인한 것이다. 작업 관리자의 "커밋된 메모리"로 셸 하나와 파이프라인을 재면 2절의 표를 확인할 수 있다.
- 프로세스 하나가 384 MiB보다 적게 시작할 수 있다. 힙의 자리 256 MiB가 대부분이다. 줄이면 `brk`만 쓰는 프로그램의 힙이 작아진다.
- wasm 메모리는 줄지 않는다. 프로그램이 `munmap`한 뒤에도 커밋은 가장 컸을 때 그대로다.

[v8-bs]: https://github.com/v8/v8/blob/14.6.202.34/src/objects/backing-store.cc
[v8-win]: https://github.com/v8/v8/blob/14.6.202.34/src/base/platform/platform-win32.cc
[v8-internal]: https://github.com/v8/v8/blob/14.6.202.34/include/v8-internal.h
[v8-ts]: https://github.com/v8/v8/blob/14.6.202.34/src/wasm/turboshaft-graph-interface.cc
[sm-abo]: https://github.com/mozilla-firefox/firefox/blob/f60f4c5558573e2d7998b8dc96478219f1bb6740/js/src/vm/ArrayBufferObject.cpp
[wk-bmh]: https://github.com/WebKit/WebKit/blob/main/Source/JavaScriptCore/runtime/BufferMemoryHandle.cpp
[cr-sandbox]: https://github.com/chromium/chromium/blob/8a4f7827ef8d0df31cbf036b0c8b31c1ce882bf3/sandbox/policy/win/sandbox_win.cc
[va]: https://learn.microsoft.com/en-us/windows/win32/api/memoryapi/nf-memoryapi-virtualalloc
[js-limits]: https://webassembly.github.io/spec/js-api/index.html#limits
[features]: https://webassembly.org/features/
[bcd]: https://github.com/mdn/browser-compat-data/blob/main/webassembly/memory64.json
[finished]: https://github.com/WebAssembly/proposals/blob/main/finished-proposals.md
[sm-blog]: https://spidermonkey.dev/blog/2025/01/15/is-memory64-actually-worth-using.html
[rust-tiers]: https://doc.rust-lang.org/nightly/rustc/platform-support.html
