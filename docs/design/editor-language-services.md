# 편집기 언어 서비스와 VS Code 확장 범위

Studio 편집기(Monaco)가 언어 기능을 어디서 얻는지, 새 언어 서버를 어떻게 붙이는지, VS Code 확장을 어디까지 받아들이는지 적는다. 코드는 `apps/web/src/projects/_utils/`에 있다.

## 1. 구조

언어 기능은 모두 Web Worker에서 돈다. 메인 스레드는 Monaco 제공자(provider)만 등록하고, 계산은 워커가 한다. 워커는 그 언어의 파일이 처음 열릴 때 만든다.

| 언어 | 어디서 | 기능 |
| --- | --- | --- |
| TypeScript, JavaScript | Monaco TS 워커 + 워크스페이스 모델·`node_modules` 타입 (`project-monaco-workspace.ts`) | 완성, 진단, 정의 이동 등 |
| CSS, SCSS, Less | Monaco CSS 워커 (vscode-css-languageservice) | 완성, 호버, 진단, 심볼, 색 표시 |
| HTML | Monaco HTML 워커 (vscode-html-languageservice) | 완성, 호버, 심볼, 링크, 접기 |
| Vue, Svelte, Astro | 자체 Monarch 문법 (`project-component-grammars.ts`) + HTML 워커 (`project-component-languages.ts`) | 강조(스크립트는 JS/TS, 스타일은 CSS/SCSS/Less로), 마크업 완성·호버 |
| JSON | Monaco JSON 워커 (vscode-json-languageservice) + 내장 스키마 (`project-json-language.ts`) | 완성, 호버, 스키마 검증, 심볼, 색 |
| YAML | yaml-language-server를 워커에서 LSP 서버로 (`project-yaml.worker.ts`) | 완성, 호버, 스키마 검증, 개요 |
| Markdown, MDX | 메인 스레드의 제목 파서 (`project-markdown-outline.ts`) | 개요(기호로 이동, 고정 스크롤) |

### 1.1 LSP-over-postMessage 브리지

JS나 wasm으로 컴파일된 언어 서버는 워커에서 그대로 돌린다. 브리지는 두 파일이다.

- `project-lsp-connection.ts`: `postMessage` 위의 JSON-RPC 2.0. vscode-languageserver의 `BrowserMessageReader`/`BrowserMessageWriter`와 같이 메시지를 객체 그대로 보낸다. 서버가 보내는 요청(`workspace/configuration` 등)은 처리기로 가고, 처리기가 없으면 MethodNotFound로 답해 서버가 기다리지 않게 한다. 취소는 `$/cancelRequest`.
- `project-lsp-client.ts`: Monaco 쪽 클라이언트. `languageIds`에 든 모델만 서버에 연다(didOpen, 증분 didChange, didClose). 서버 capability를 보고 완성, 호버, 문서 심볼, 서식 제공자를 등록하고, `publishDiagnostics`를 마커로 바꾼다. 변환은 `project-lsp-convert.ts`의 순수 함수다.

새 언어 서버를 붙이는 순서:

1. 서버를 `createConnection(new BrowserMessageReader(self), new BrowserMessageWriter(self))`로 시작하는 워커 진입점을 만든다. 서버가 Node 모듈을 쓰면 Next 빌드의 브라우저 대체 모듈(`path` 등)로 충분한지 확인한다.
2. 메인 스레드에서 그 언어의 첫 모델이 생길 때 워커를 만들고 `startLanguageClient(monaco, { endpoint: worker, languageIds, markerOwner, configuration })`를 부른다. `project-yaml-language.ts`가 예다.
3. 워크스페이스 파일이 필요하면 `workspace/configuration`이나 사용자 정의 요청으로 넘긴다. 지금 서버들은 열린 모델만 본다.

**왜 직접 만들었나.** monaco-languageclient는 `@codingame/monaco-vscode-api`로 VS Code 워크벤치 서비스를 통째로 끌어와 번들이 수 MB 늘고, Monaco 버전을 그 패키지에 맞춰야 한다. Monaco 0.57에 든 `monaco.lsp.MonacoLspClient`는 언어와 상관없이 모든 모델을 서버에 열고, URI를 소문자로 바꾸고, `workspace/configuration`에 답하지 않아 yaml-language-server와 맞지 않는다. 필요한 기능만 300줄 남짓으로 두는 편이 작고 고치기 쉽다. 정의 이동, 이름 바꾸기, 코드 액션은 쓰는 서버가 생기면 같은 방식으로 더한다.

### 1.2 스키마

`project-editor-schemas.ts`가 파일 패턴과 스키마를 묶는다. 스키마 파일은 `editor-schemas/*.schema.json`에 두고(SchemaStore와 Compose 명세, Apache-2.0), `tooling/vendor-editor-schemas.ts`로 갱신한다. 이 스크립트는 스키마끼리의 `$ref`는 내장 URI로 고치고, 내장하지 않은 스키마로의 `$ref`는 지운다(그 속성은 무엇이든 받는다). 실행 중에는 네트워크로 스키마를 받지 않는다. 파일 안의 `$schema` URL도 읽지 않는다.

| 파일 | 스키마 |
| --- | --- |
| `package.json` | package (ESLint, Prettier 설정 부분 포함) |
| `tsconfig*.json`, `jsconfig*.json` | tsconfig |
| `.eslintrc`, `.eslintrc.json/.yml/.yaml` | eslintrc |
| `.prettierrc`, `.prettierrc.json/.yml/.yaml` | prettierrc |
| `.github/workflows/*.yml` | GitHub Actions 워크플로 |
| `action.yml` | GitHub Actions 액션 |
| `.github/dependabot.yml` | Dependabot |
| `compose*.yaml`, `docker-compose*.yml` | Compose |
| `pnpm-workspace.yaml` | pnpm workspace |

스키마는 파일마다 따로 청크로 나뉘어, 그 파일이 처음 열릴 때 불러온다. JSON은 편집기가, YAML은 서버 워커가 불러온다.

### 1.3 지연 로딩과 크기

편집기 자체가 Studio 첫 화면 뒤에 `next/dynamic`으로 불러오는 청크다. 이번에 더한 것은 모두 그 안에서 다시 나뉜다. Vue/Svelte/Astro 문법은 그 파일을 열 때, 스키마는 맞는 파일을 열 때, YAML 서버 워커는 첫 YAML 파일을 열 때, Vim·Emacs는 그 모드를 고를 때, VS Code 테마 변환기는 테마 파일을 고를 때 받는다. YAML 서버의 Prettier 서식기는 꺼 두고(서식은 편집기의 Prettier가 맡는다) 워커 번들에서는 빈 모듈로 바꾼다(`next.config.ts`).

## 2. VS Code 확장 범위

**결정: 임의의 VS Code 확장은 지원하지 않는다.** 확장은 VS Code 확장 호스트(Node 프로세스)와 `vscode` API 전체(워크벤치, 터미널, 파일 시스템, 웹뷰)를 전제로 한다. Monaco는 편집기 위젯만 있고 그 API가 없다. 확장 호스트를 브라우저에서 흉내 내려면 `@codingame/monaco-vscode-api` 같은 워크벤치 재구현을 들여야 하는데, 번들이 커지고 Monaco 업그레이드가 그 패키지에 묶이며, 확장이 실행하는 남의 코드를 격리하는 문제가 새로 생긴다.

대신 확장이 주로 해 주던 일을 다음으로 대신한다.

- **언어 지원**: 위 표의 언어 서비스. 다른 언어는 JS나 wasm으로 빌드된 언어 서버가 있으면 1.1의 순서로 붙인다.
- **키 바인딩**: 편집기 설정의 **키 바인딩**에서 기본, Vim(monaco-vim), Emacs(monaco-emacs)를 고른다. 브라우저에 저장된다.
- **테마**: 편집기 메뉴의 **VS Code 테마 가져오기…**로 VS Code 색 테마 JSON 파일을 읽는다. 워크벤치 `colors`는 그대로 쓰고, TextMate `tokenColors`는 Monaco 문법이 내는 토큰 갈래(키워드, 문자열, 주석, 타입, 태그 등)에 가장 잘 맞는 범위의 색을 준다. 의미 토큰 색, `include`한 파일, 아이콘 테마는 읽지 않는다. VSIX 파일은 받지 않는다(압축을 풀어 테마 JSON을 고른다).
- **서식과 린트**: Prettier와 ESLint 워커(이슈 #12, #13).

확장 마켓플레이스, 확장 설치 UI, 스니펫·명령 기여, 디버거 어댑터는 범위 밖이다.
