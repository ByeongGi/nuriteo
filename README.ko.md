# NURITEO

NURITEO는 GitHub 프로젝트나 템플릿을 브라우저에서 열고 설치, 편집, 실행과 Preview까지 이어갈 수 있는 오픈소스 browser-native 개발 환경이다.

현재 저장소는 브라우저 Runtime과 IDE 기능을 Self-hosted 서비스로 확장하는 단계다. Managed Cloud, 결제, 폰홈 활성화는 현재 범위에 포함하지 않는다. 데스크톱 Chrome에서 Vite 프로젝트를 열고 수정하고 Preview할 수 있다. 임의의 npm 패키지, 모바일 Safari, 브라우저 안의 Docker, 직접 TCP 데이터베이스, 네이티브 애드온, 임의 네이티브 바이너리는 지원 범위 밖이다.

English guide: [README.md](./README.md).

## 사용자 안내

처음 쓰는 사람을 위한 안내는 [docs/user](./docs/user/README.md)에 있다. 시작하기, 프로젝트 만들기, Studio, 저장과 버전 기록, Git, 공유, 단축키, 문제 해결을 다룬다. 앱 안에서는 **도움말**(`/help`)에서 같은 내용을 볼 수 있다.

## 개발 시작

요구 사항:

- Node.js 24.17 이상, 25 미만
- pnpm 11.15 이상, 12 미만
- Rust toolchain 1.97

```bash
pnpm install
pnpm dev
```

`pnpm dev`는 PostgreSQL과 RustFS는 컨테이너로 유지하고, Core는 Rust 소스 변경 시 자동 재빌드·재시작하며, Web은 Next.js HMR로 저장 즉시 갱신한다. 기본 접속 주소는 `http://127.0.0.1:3000`이다. 종료 후에도 데이터 컨테이너는 남아 다음 실행이 빠르며 `pnpm dev:stack:down`으로 정지할 수 있다.

Studio는 추가 설정 없이 가상 커널(브라우저 안의 Node, 데스크톱 Chrome)에서 프로젝트를 돌린다. 런타임 출처는 `*.runtime.localhost`를 쓰고 서명 키는 `.local/nuriteo-compose`에 만든다. 이전 런타임을 쓰려면 `NURITEO_VIRTUAL_KERNEL=0`을 준다. `pnpm dev:stack`도 같다. 배포에서 커널을 켜는 방법은 `deploy/compose/README.md`의 "Virtual kernel runtime origin"에 있다.

Backend와 Web을 독립적으로 재시작하려면 터미널을 나누어 실행한다. 첫 번째 터미널의 Backend는 PostgreSQL과 RustFS를 준비하고 Core를 실행하며, 두 번째 터미널의 Web만 자유롭게 종료하거나 다시 켤 수 있다.

```bash
# 터미널 1: DB + 오브젝트 스토리지 + Core
pnpm dev:backend

# 터미널 2: Next.js Web
pnpm dev:web
```

`pnpm dev:fe`는 `pnpm dev:web`과 같은 FE 전용 명령이다.

프로덕션 이미지와 동일한 경계로 PostgreSQL, RustFS, Core, Web을 함께 검증하려면:

```bash
pnpm dev:stack
```

최초 실행 시 `.local/nuriteo-compose`에 개발 전용 인증정보와 TLS가 생성된다.
접속 정보는 `pnpm dev:stack:credentials`, 상태는 `pnpm dev:stack:status`로 확인한다.
`pnpm dev:stack:down`은 데이터를 보존하며, `pnpm dev:stack:reset`만 데이터와 인증정보를 삭제한다.

주요 검증 명령:

```bash
pnpm check:workspace
pnpm lint
pnpm format:check
pnpm check:types
pnpm test:web
pnpm test:workspace-runtime
cargo test --workspace
```

린트는 oxlint, 포맷은 oxfmt를 쓴다. `pnpm lint:fix`와 `pnpm format`이 고친 내용을 적용하며, 벤더·생성·픽스처 파일은 둘 다 건너뛴다.

런타임과 브라우저 테스트는 npm 패키지(Next.js, Vite 등)를 `tests/fixtures/` 아래 각 픽스처의 `tarballs.json`에 버전과 무결성 해시로 고정한 tarball에서 가져온다. 처음 한 번, 그리고 고정값이 바뀔 때마다 받아서 검증한다:

```bash
pnpm fetch:test-inputs
```

캐시에 없는 것만 내려받고, 모든 tarball을 고정값과 대조하며, 테스트가 디스크에서 읽는 픽스처는 그 tarball만으로 설치한다. 캐시는 `tests/fixtures/.inputs/`(git 제외)이고 `NURITEO_TEST_INPUTS`로 바꿀 수 있다. 입력이 없는 테스트는 실패하며 이 명령을 알려 준다. `node packages/module-loader/test/browser/test-inputs.ts --check`는 내려받지 않고 검증만 하고, `--update <fixture>`는 픽스처 하나를 레지스트리 기준으로 다시 고정한다.

푸시 전에 CI 작업을 CI와 같은 방식으로 Linux에서 돌리려면(Podman 필요):

```bash
pnpm ci:local ci-fast typescript-and-unit        # 작업 id는 `jobs:` 아래의 키
pnpm ci:local ci-integration integration --steps 5-12
```

작업 트리를 워크플로와 같은 Node, pnpm, Rust 버전의 Ubuntu 24.04 컨테이너에 복사하고, `run:` 단계를 순서대로 모두 실행하며, 실패해도 계속 진행한 뒤 통과/실패 표를 출력한다. 단계별 로그는 처음에 출력하는 디렉터리에 남는다.

## 라이선스

NURITEO는 [Apache License 2.0](./LICENSE)으로 배포한다.
