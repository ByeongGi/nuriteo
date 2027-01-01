# 바깥 네트워크와 네트워크 게이트웨이

가상 커널 안의 Linux 프로그램이 커널 밖의 서버와 TCP, UDP로 말하고 이름을 찾는 길이다. 브라우저는 임의의 TCP 연결을 열 수 없으므로 서버가 대신 연다. 남의 부탁으로 연결을 여는 서버는 공개 프록시나 내부망으로 들어가는 구멍(SSRF)이 되기 쉽다. 그래서 게이트웨이는 **기본으로 꺼져 있고**, 켜도 운영자가 적은 곳에만 닿는다.

## 1. 게이트웨이 없이 되는 것

- 루프백(`127.0.0.0/8`, `::1`)과 Unix 소켓은 커널 안에서 끝난다. 한 프로젝트 안의 서버와 클라이언트(개발 서버, PostgreSQL, Redis, SSH)는 게이트웨이가 필요 없다.
- npm 레지스트리와 Google Fonts로의 HTTP는 브라우저의 `fetch`로 나간다([가상 커널 설계](virtual-kernel.md) 9.1절).
- 그 밖의 연결은 되지 않는다. `/etc/resolv.conf`는 아무도 듣지 않는 `127.0.0.1`을 가리키고, 이름 찾기는 바로 실패한다.

게이트웨이가 켜지면 `curl`, `wget`, `git`, `pip` 같은 프로그램이 고치지 않은 채로 바깥 서버와 말한다. 이 프로그램들은 Studio에 들어 있지 않다. 시험은 호스트가 root로 Alpine의 파일을 놓고 돌린다.

## 2. 구조

```text
게스트 프로그램 → 커널(소켓) → 커널 워커의 GatewayRelay
                                   │ MessagePort: 바이너리 프레임
                     런타임 출처 ──┼────────────────────────
                     앱 출처       ▼
                               NetworkBridge(앱 페이지)
                                   │ WebSocket 하나, 세션 쿠키
                                   ▼
                     Web(중계만) → Core의 네트워크 게이트웨이 → TCP, UDP, DNS
```

| 조각 | 자리 |
|---|---|
| 커널 쪽 중계 | `packages/browser-host/src/net/gateway-relay.ts` |
| 프레임 형식 | `gateway-wire.ts`, `crates/nuriteo-server/src/network_gateway/wire.rs` |
| 정책 | `gateway-policy.ts`, `network_gateway/policy.rs` |
| 이름 서버 | `dns.ts`(커널 워커 안) |
| 페이지의 다리 | `apps/web/src/runtime/kernel/network-bridge.ts` |
| Core의 세션 | `network_gateway/session.rs`, WebSocket은 `project/network.rs` |
| Node의 게이트웨이 | `node-gateway.ts`. 시험과 명령줄용이고 `node:net`을 쓴다 |

정책과 프레임은 TypeScript와 Rust 두 벌이다. 둘이 갈라지지 않도록 같은 사례 파일(`tests/fixtures/network-gateway/policy.json`, `wire.json`)을 두 쪽의 시험이 읽는다.

**WebSocket은 탭마다 하나다.** 연결마다 하나씩 열면 연결할 때마다 세션 확인과 핸드셰이크가 들고, 브라우저의 WebSocket 수 제한에 걸리며, 사용자별 상한을 세기도 어렵다. 대신 한 연결이 다른 연결을 막지 않도록 연결마다 크레딧을 둔다. 한쪽은 상대가 준 만큼(처음 256 KiB)만 보낸다. 게스트가 읽지 않으면 커널의 중계 버퍼가 차고, 크레딧이 끊기고, 게이트웨이가 바깥 소켓을 읽지 않는다. 반대 방향도 같다.

**자격 증명은 앱 페이지에만 있다.** 게스트가 도는 런타임 출처는 앱과 다른 사이트이고 쿠키가 없다. 커널은 포트 하나만 받는다. 다리는 프레임을 해석하지 않고 크기만 보고 넘기며, 해석과 판단은 Core가 한다. 런타임 프레임의 CSP는 바뀌지 않는다.

**쓸 때 연다.** 첫 프레임이 나갈 때 WebSocket을 연다. 끊기면 커널의 연결은 모두 리셋되고, 다음 사용 때 1초에서 30초까지 늘어나는 간격을 두고 다시 연다.

**TLS는 게스트에서 끝난다.** 게스트의 OpenSSL이 게스트의 인증서 묶음으로 서버를 확인한다. 게이트웨이는 암호문만 옮기고, TLS를 풀거나 인증서를 바꾸지 않는다.

## 3. 소켓에서 보이는 모습

| 일 | 게스트가 보는 것 |
|---|---|
| 비차단 `connect` | `EINPROGRESS`, 그다음 쓰기 가능과 `SO_ERROR` |
| 듣는 이가 없음 | `ECONNREFUSED` |
| 길이 없음, 게이트웨이와 끊김 | `ENETUNREACH` |
| 호스트에 닿지 못함 | `EHOSTUNREACH` |
| 10초 안에 연결되지 않음 | `ETIMEDOUT` |
| **정책이 거절함** | `EACCES`. `connect(2)`가 방화벽 규칙의 거절에 쓰는 값이라 "서버가 죽었다"와 구별된다 |
| 상한을 넘음 | `ENOBUFS` |
| 거절된 데이터그램 | 조용히 사라진다 |

`shutdown(SHUT_WR)`은 바깥 서버에 그대로 전해진다(반만 닫힌 연결). 비정상 종료는 양쪽 모두 RST다. `getsockname`은 `10.0.2.15` 또는 `fd00::15`, `getpeername`은 진짜 주소다. `TCP_NODELAY`와 `SO_KEEPALIVE`는 받아들이고, 바깥 소켓은 늘 `TCP_NODELAY`로 연다.

바깥에서 게스트로 들어오는 연결은 없다.

## 4. 이름

게이트웨이가 켜진 커널은 부팅할 때 `/etc/resolv.conf`에 `nameserver 10.0.2.3`을 쓴다. 꺼진 채 다시 부팅하면 되돌린다. 사용자가 고친 파일은 건드리지 않는다. 그 주소의 53번 포트(UDP와 TCP)에는 커널 워커의 작은 이름 서버가 답한다. musl의 해석기가 고치지 않은 채로 동작한다.

- `A`와 `AAAA`만 묻는다. 게이트웨이에는 DNS 메시지가 아니라 이름이 가고, 게이트웨이는 자기 해석기로 찾는다. 역조회는 `NXDOMAIN`, 다른 종류는 `NOTIMP`다.
- 답이 데이터그램에 들어가지 않으면 `TC`를 세우고 게스트가 TCP로 다시 묻는다. EDNS 크기는 4096까지 따른다.
- 게이트웨이에 IPv6 길이 없으면 `AAAA`는 비어 있다.
- **규칙이 열 수 없는 이름은 찾지 않는다.** 이름을 묻는 것만으로 그 이름의 서버에 정보가 나가기 때문이다. `public` 규칙이 있으면 모든 이름을 묻는다.
- **닿을 수 없는 주소는 답에서 뺀다.** 남는 것이 없으면 `NXDOMAIN`이다.

DoH를 쓰지 않은 이유는 셋이다. 게이트웨이가 스스로 찾아야 주소를 검사할 수 있고, 제3의 해석기에 사용자의 이름이 가지 않으며, 운영자의 내부 이름도 찾을 수 있다.

Node 계층(8.5절)의 `dns.lookup`은 아직 합성 주소를 주고 `fetch` 중계로 간다. 그래서 Node 프로그램은 이름으로는 게이트웨이를 쓰지 않고, 주소로 연결할 때만 쓴다.

## 5. 정책

규칙은 `대상:포트`다. 포트는 꼭 적는다.

| 대상 | 뜻 |
|---|---|
| `public` | 인터넷의 모든 주소. 사설망과 특수 주소는 들지 않는다 |
| `example.com` | 이 세션이 그 이름으로 찾은 주소. 공개 주소만 |
| `*.example.com` | 그 아래의 이름. `example.com` 자신은 들지 않는다 |
| `192.168.1.0/24`, `10.0.0.5`, `[fd00::/8]` | 주소와 블록. **공개가 아닌 주소를 여는 유일한 길이다** |

포트는 `443`, `8000-8010`, `*`다. `/8`보다 넓은 IPv4 블록과 `/7`보다 넓은 IPv6 블록은 받지 않는다. 거절 규칙이 허용 규칙을 이긴다. 적히지 않은 것은 닫혀 있다. TCP와 UDP에 같은 규칙을 쓴다.

허용 목록에 `public:*`이 있어도 다음은 닫혀 있다. 루프백, 링크 로컬(클라우드 메타데이터 `169.254.169.254` 포함, `fe80::/10`), 사설망(`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), CGNAT(`100.64/10`), 멀티캐스트와 예약 주소, 문서용 주소, Azure의 호스트 주소(`168.63.129.16`), IPv4를 품은 IPv6(`2002::/16`, `64:ff9b::/96`, `::ffff:0:0/96`은 IPv4로 바꿔 검사), 그리고 **게이트웨이가 도는 서버 자신의 주소**다.

서버 자신의 주소는 두 가지로 안다. 그 주소로 보낼 때 커널이 고르는 출발 주소가 목적지와 같으면 이 기계의 주소다(데이터그램 소켓을 연결만 하고 보내지 않는다). `NURITEO_EXTERNAL_URL`의 호스트가 풀리는 주소도 자신으로 본다.

**검사한 주소에 연결한다.** 연결 요청은 이름이 아니라 주소로 온다. 게이트웨이는 그 주소를 검사하고 바로 그 주소에 연결하며, 이름을 다시 찾지 않는다. 그래서 이름의 답이 나중에 사설 주소로 바뀌어도(DNS 재바인딩) 소용이 없다. 이름 규칙은 이 세션에서 10분 안에 그 이름으로 찾은 주소에만 맞는다.

**UDP.** 게스트의 포트와 상대의 짝마다 연결된 소켓을 하나 둔다. 첫 데이터그램에서 상대를 검사하고, 그 상대의 답만 들어온다. 60초 동안 조용하면 닫는다.

## 6. 누가 쓸 수 있나

`GET /api/v1/workspaces/{users|organizations}/{id}/projects/{id}/network`의 WebSocket이다.

- 꺼져 있으면 404다.
- 살아 있는 세션 쿠키, 정확한 `Origin`, 활성 프로젝트의 **쓰기** 권한이 모두 있어야 한다. 읽기 권한자, 공유 링크, 임베드는 쓰지 못한다.
- 30초마다 다시 확인한다. 로그아웃하거나 권한을 잃으면 그 세션의 모든 연결이 끊긴다.

| 상한 | 값 |
|---|---|
| 사용자별 동시 연결(UDP 상대 포함) | 64(설정) |
| 서버 전체 동시 연결 | 1024 |
| 사용자별 WebSocket | 4 |
| 사용자별 전송량 | 시간당 1 GiB(설정), 양방향 합 |
| 새 연결 | 초당 10, 한꺼번에 100 |
| 이름 찾기 | 초당 20, 한꺼번에 200, 동시에 32 |
| 데이터그램 | 초당 500, 한꺼번에 5000 |
| 유휴 연결 | 5분 |

상한은 Core 프로세스 하나의 메모리에서 센다. Core를 여러 벌 돌리면 그만큼 늘어난다.

## 7. 기록

- **감사 로그.** 세션이 열리고 닫힐 때 `network_gateway.session_opened`, `network_gateway.session_closed`를 `audit_events`에 쓴다. 닫힌 기록에는 연결과 거절의 수, 바이트 수, 목적지 주소와 포트(64개까지)가 있다. 연 기록을 쓰지 못하면 세션을 열지 않는다.
- **서버 로그.** 연결마다 `network_gateway.connection` 한 줄(주소, 포트, 이름, 바이트, 시간), 거절마다 `network_gateway.refused` 한 줄이다. 사용자 대신 세션 번호가 있고, 감사 로그의 대상 번호와 같다.
- 내용은 어디에도 쓰지 않는다. 감사 로그에는 이름도 쓰지 않는다. 이름은 게스트가 정한 글이고, 감사 로그는 자격 증명처럼 보이는 글을 거절한다.

## 8. 운영자: 켜고 좁히기

Core와 Web에 같은 변수를 준다. Web은 `NURITEO_NETWORK_GATEWAY_ENABLED`만 읽는다.

| 변수 | TOML(`[network_gateway]`) | 기본 |
|---|---|---|
| `NURITEO_NETWORK_GATEWAY_ENABLED` | `enabled` | `false` |
| `NURITEO_NETWORK_GATEWAY_ALLOW` | `allow`(목록) | 없음. 켜면 하나 이상 필요하다 |
| `NURITEO_NETWORK_GATEWAY_DENY` | `deny`(목록) | 없음 |
| `NURITEO_NETWORK_GATEWAY_CONNECTIONS` | `connections` | `64` |
| `NURITEO_NETWORK_GATEWAY_HOURLY_MIB` | `hourly_mib` | `1024` |

```sh
NURITEO_NETWORK_GATEWAY_ENABLED=true
# 쉼표나 빈칸으로 나눈다. 좁은 것부터 시작한다.
NURITEO_NETWORK_GATEWAY_ALLOW="github.com:443, *.githubusercontent.com:443, pypi.org:443, files.pythonhosted.org:443, dl-cdn.alpinelinux.org:443"
NURITEO_NETWORK_GATEWAY_DENY="203.0.114.7:*"
```

Compose에서는 `compose.network-gateway.yaml`을 덧붙인다. `compose.yaml`만으로는 켜지지 않는다. 규칙이 틀렸거나 켰는데 허용이 비어 있으면 Core가 시작하지 않는다.

- `public:443`은 HTTPS 전체를 연다. 편하지만 사용자가 이 서버의 IP로 인터넷에 나간다. 아는 사람만 쓰는 설치에서만 쓴다. `public:25`(메일)는 열지 않는다.
- NAT 뒤에서 이 서버가 쓰는 공개 주소는 게이트웨이가 알 수 없다. 공개 주소로 돌아오면 안 되는 것이 있으면 `DENY`에 적는다.
- **게이트웨이의 정책만 믿지 않는다.** Core의 네트워크에도 방화벽이나 egress 정책을 둔다. 클라우드에서는 메타데이터 서비스의 IMDSv2를 강제한다.
- Helm 차트에는 아직 이 설정의 값이 없다. 차트의 `NetworkPolicy`는 Core의 바깥 연결을 `networkPolicy.externalEgress`로 막으므로, 게이트웨이를 쓰려면 둘을 함께 더해야 한다.
- 앞단 프록시는 `/network`의 WebSocket 업그레이드를 넘겨야 한다. 실시간 협업의 `/realtime`과 같다.

## 9. 위협 모델

게스트 코드는 커널과 Node 계층을 완전히 뚫고 포트에 아무 바이트나 보낼 수 있다고 가정한다. 사용자 자신이 악의적일 수도 있다. 지켜야 할 것은 서버의 내부망, 서버의 평판(IP), 다른 사용자, 그리고 사용자의 세션이다.

| 공격 | 막는 것 |
|---|---|
| 내부망과 메타데이터로 연결(SSRF) | 공개가 아닌 주소는 블록 규칙 없이 닫혀 있다. 이름 규칙으로는 열리지 않는다 |
| DNS 재바인딩 | 검사한 주소에 연결한다. 이름을 다시 찾지 않는다 |
| 주소를 다르게 적기(`::ffff:127.0.0.1`, `0.0.0.0`, 6to4, NAT64) | 주소는 바이트로 오고, IPv4로 바꿔 검사하며, 2000::/3 밖은 공개가 아니다 |
| 서버 자신에게 돌아오기 | 기계의 주소와 앱 URL의 주소를 닫는다 |
| 공개 프록시로 쓰기 | 기본으로 꺼짐, 세션과 쓰기 권한, 허용 목록, 상한, 감사 로그 |
| 다른 사이트가 사용자의 쿠키로 열기 | 정확한 `Origin` 검사. WebSocket은 CORS를 거치지 않는다 |
| 게스트가 세션을 훔치기 | 쿠키는 앱 페이지에만 있고 `HttpOnly`다. 게스트 출처는 포트만 갖는다 |
| 서버 자원 고갈 | 연결, 속도, 바이트, 유휴 시간의 상한. 연결마다 크레딧, 답장 대기열은 프레임 32개 |
| 망가진 프레임 | 해석에 실패하면 세션을 닫는다(1008) |
| 해석기 막기 | 시스템 해석기의 스레드를 64개로 묶는다 |

**남는 위험**

- 허용된 곳으로는 프로젝트의 내용이 나갈 수 있다. 악성 패키지는 허용된 서버에 무엇이든 보낸다. TLS라 내용은 기록에도 보이지 않는다. 허용 목록을 좁히는 것이 유일한 대책이다.
- 이름 규칙은 주소로 강제된다. CDN처럼 여러 이름이 한 주소를 나누면 허용된 이름의 주소로 같은 CDN의 다른 이름에 닿는다.
- 이름의 거절 규칙(`evil.example:*`)은 다른 이름으로 같은 주소를 찾으면 비켜 갈 수 있다. 꼭 막아야 하면 블록으로 적는다.
- `public` 규칙이 있으면 이름 찾기가 정보를 흘리는 길이 된다.
- 사용자들은 서버의 IP를 나눠 쓴다. 한 사람의 남용으로 IP가 차단될 수 있다.

## 10. 시험

| 시험 | 보는 것 |
|---|---|
| `cargo test -p nuriteo-server --lib network_gateway` | 정책과 프레임의 공통 사례, 기본 거절, 재바인딩, 크레딧, 상한, UDP, 세션이 끝나면 연결도 끝남 |
| `postgres-project-realtime/run.sh`(`NURITEO_PROJECT_REALTIME_TEST_NAME=network_gateway_needs_a_writer_and_keeps_to_its_policy`) | 실제 PostgreSQL로 404, 401, 403, 429, 권한 회수, 감사 기록 |
| `packages/browser-host/test/net/gateway.test.ts` | TypeScript의 같은 정책과 프레임, DNS 메시지, Node 게이트웨이 |
| `pnpm test:elf-network` | Alpine의 `curl`, `wget`, `nc`, `git`, `pip`. HTTPS와 시험용 인증 기관, TCP로 다시 묻는 DNS, 8 MB 전송, 닫힌 주소 |
| `pnpm test:elf-apk` | Alpine의 `apk`. 서명 확인을 켠 채로 `update`, `add`, `del`. 모르는 열쇠의 색인과 바뀐 패키지를 거절하고, 설치한 패키지가 다시 부팅한 뒤에도 남는다 |
| `pnpm --filter @nuriteo/web test:kernel-network-browser` | Chrome의 Studio에서 터미널부터 WebSocket까지 |

시험의 서버는 모두 시험 프로세스 안에 있고 인터넷을 쓰지 않는다. `apk` 시험의 저장소는 Alpine이 서명한 진짜 패키지를 고정한 것이고, 색인은 시험이 만들어 자기 열쇠로 서명한다. Alpine의 색인은 패키지가 바뀔 때마다 달라져 고정할 수 없기 때문이다. `NURITEO_TEST_INTERNET=1`을 주면 `test:elf-network`는 진짜 `https://example.com`을, `test:elf-apk`는 Alpine의 진짜 저장소를 Alpine의 열쇠로 쓴다.

## 11. 없는 것

- 바깥에서 게스트로 들어오는 연결, ICMP(`ping`), 원시 소켓, 멀티캐스트, UDP 브로드캐스트.
- 이름 서버의 `MX`, `TXT`, `SRV` 같은 다른 종류.
- Studio 터미널에서 치는 `apk add`. 터미널은 uid 1000이고 root가 될 길이 없으며, `apk`와 그 기본 파일이 Studio에 들어 있지 않다.
- 여러 Core 프로세스 사이에서 나누는 상한.
- Helm 차트의 설정 값.
