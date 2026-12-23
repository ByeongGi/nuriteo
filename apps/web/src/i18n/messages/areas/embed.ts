import { defineMessages } from "#src/i18n/define-messages.ts";

export const embed = defineMessages(
  {
    dialog: {
      title: "임베드",
      audiencePublic:
        "문서나 블로그에 붙여 넣으면 이 프로젝트를 바로 보고 실행할 수 있습니다. 방문자가 고친 내용은 저장되지 않습니다.",
      audienceShare:
        "코드에 공유 링크가 들어 있습니다. 코드를 넣은 페이지를 보는 사람은 누구나 이 프로젝트를 읽을 수 있고, 링크를 폐기하면 임베드도 함께 막힙니다. 조직 멤버 전용 링크는 로그인한 멤버에게만 보입니다.",
      audienceSignedIn:
        "이 프로젝트를 볼 수 있는 사람이 로그인한 상태에서만 보입니다. 다른 사이트에 넣으려면 관리자가 그 사이트를 임베드 허용 출처에 추가해야 합니다.",
      initialView: "처음 보이는 화면",
      filesDescription: "쉼표로 여러 파일을 적으면 탭으로 열리고 첫 파일이 보입니다.",
      filesLabel: "열 파일",
      theme: "테마",
      initialPath: "미리보기 시작 경로",
      showTerminal: "터미널 표시",
      hideExplorer: "파일 탐색기 숨기기",
      clickToLoad: "눌러서 불러오기",
      clickToLoadDescription:
        "방문자가 누르기 전까지 프로젝트를 실행하지 않습니다. 한 페이지에 여러 개를 넣을 때 좋습니다.",
      sdkDescription:
        "@nuriteo/embed-sdk로 넣으면 파일을 쓰거나 미리보기 주소를 읽는 등 페이지에서 프로젝트를 조종할 수 있습니다.",
      copied: "복사했습니다.",
      copyFailed: "복사하지 못했습니다. 위 칸에서 직접 복사하세요.",
      close: "닫기",
      copyHtml: "HTML 복사",
      viewBoth: "둘 다",
      viewEditor: "편집기",
      viewPreview: "미리보기",
      themeSystem: "보는 사람의 시스템 설정",
      themeLight: "라이트",
      themeDark: "다크"
    },
    frame: {
      preparing: "Studio를 준비하고 있습니다",
      loadingEditor: "편집기를 불러오는 중…",
      openInNuriteo: "NURITEO에서 열기",
      openInNuriteoNewTab: "NURITEO에서 열기 (새 탭)",
      openNuriteo: "NURITEO 열기",
      notIsolated:
        "이 페이지에서는 프로젝트를 실행할 수 없습니다. 임베드한 페이지가 Cross-Origin-Opener-Policy: same-origin과 Cross-Origin-Embedder-Policy: require-corp 헤더를 보내야 합니다.",
      githubDescription:
        "GitHub 저장소를 내 워크스페이스의 새 프로젝트로 열어 브라우저에서 실행합니다. 새 탭에서 열립니다."
    },
    pages: {
      notFoundTitle: "찾을 수 없습니다",
      notFoundDescription: "임베드 주소가 올바른지 확인하세요.",
      mfaTitle: "2단계 인증이 필요합니다",
      mfaDescription: "NURITEO에서 2단계 인증을 마친 뒤 이 페이지를 새로고침하세요.",
      signInTitle: "로그인이 필요합니다",
      signInDescription:
        "이 프로젝트는 볼 수 있는 사람에게만 보입니다. 새 탭에서 로그인한 뒤 이 페이지를 새로고침하세요. 다른 사이트에 넣은 임베드에서는 브라우저가 로그인 정보를 보내지 않을 수 있습니다.",
      signIn: "로그인",
      projectUnavailableTitle: "프로젝트를 열 수 없습니다",
      serverBusy: "서버가 잠시 응답하지 않습니다. 잠시 후 새로고침하세요.",
      projectNotFoundTitle: "프로젝트를 찾을 수 없습니다",
      projectNotFoundDescription: "없는 프로젝트이거나 볼 권한이 없습니다.",
      githubTitle: "GitHub 저장소",
      exampleTitle: "공개 예제",
      exampleNotFoundTitle: "예제를 찾을 수 없습니다",
      exampleNotFoundDescription: "게시가 취소되었거나 주소가 바뀌었습니다.",
      exampleFailedTitle: "예제를 불러오지 못했습니다",
      exampleFailedDescription: "서버가 잠시 응답하지 않습니다. 잠시 후 페이지를 새로고침하세요.",
      sharedTitle: "공유된 프로젝트",
      sharedEmpty: "아직 저장된 파일이 없습니다.",
      sharedSignInDescription: "조직 멤버에게만 공유된 프로젝트입니다. 새 탭에서 열어 로그인하세요.",
      shareUnavailableTitle: "공유 링크를 열 수 없습니다",
      shareUnavailableDescription: "링크가 폐기되었거나 만료되었습니다.",
      projectLoadFailedTitle: "프로젝트를 불러오지 못했습니다"
    },
    entry: {
      embedCode: "임베드 코드",
      embedCodeCreate: "임베드 코드 만들기",
      examplePanelTitle: "임베드",
      examplePanelDescription: "문서나 블로그에 이 예제를 넣습니다. 방문자는 바로 코드를 보고 실행할 수 있습니다.",
      editor: "편집기",
      unsavedCopy: "저장되지 않는 사본"
    },
    tooling: {
      eslintWorkerFailed: "ESLint 작업자를 시작하지 못했습니다.",
      fixProblem: "{rule}: 문제 고치기",
      disableRuleOnLine: "이 줄에서 {rule} 끄기",
      fixAll: "ESLint로 고칠 수 있는 문제 모두 고치기",
      prettierWorkerFailed: "Prettier 작업자를 시작하지 못했습니다.",
      prettierIgnored: "{path}에 있는 파일이라 서식을 맞추지 않았습니다.",
      prettierUnsupported: "Prettier가 서식을 맞출 수 없는 파일 형식입니다.",
      prettierUnknownReply: "Prettier 작업자가 알 수 없는 응답을 보냈습니다.",
      configNotObject:
        "{path}는 객체를 바로 내보내는 형태만 읽을 수 있습니다. import나 함수 호출이 있으면 .prettierrc(JSON)로 옮겨 주세요.",
      configShared:
        "{path}가 공유 설정 패키지를 가리킵니다. 편집기에서는 공유 설정을 읽을 수 없어 서식을 맞추지 않았습니다.",
      configToml: "{path}(TOML)는 아직 읽을 수 없습니다. .prettierrc(JSON)로 옮겨 주세요.",
      configInvalid: "{path}를 해석하지 못했습니다. 문법을 확인해 주세요."
    }
  },
  {
    dialog: {
      title: "Embed",
      audiencePublic:
        "Paste it into docs or a blog and readers can view and run this project right away. Visitors' edits are not saved.",
      audienceShare:
        "The code contains a share link. Anyone viewing the page it's on can read this project, and revoking the link blocks the embed too. Members-only links show only to signed-in members.",
      audienceSignedIn:
        "Shows only to people who can view this project and are signed in. To use it on another site, an administrator must add that site to the allowed embed origins.",
      initialView: "Initial view",
      filesDescription: "List several files separated by commas to open them as tabs; the first one is shown.",
      filesLabel: "Files to open",
      theme: "Theme",
      initialPath: "Preview start path",
      showTerminal: "Show terminal",
      hideExplorer: "Hide file explorer",
      clickToLoad: "Click to load",
      clickToLoadDescription:
        "The project doesn't run until the visitor clicks. Useful when a page has several embeds.",
      sdkDescription:
        "Embed with @nuriteo/embed-sdk to control the project from your page, such as writing files or reading the preview URL.",
      copied: "Copied.",
      copyFailed: "Couldn't copy. Copy it from the field above.",
      close: "Close",
      copyHtml: "Copy HTML",
      viewBoth: "Both",
      viewEditor: "Editor",
      viewPreview: "Preview",
      themeSystem: "Viewer's system setting",
      themeLight: "Light",
      themeDark: "Dark"
    },
    frame: {
      preparing: "Preparing Studio",
      loadingEditor: "Loading the editor…",
      openInNuriteo: "Open in NURITEO",
      openInNuriteoNewTab: "Open in NURITEO (new tab)",
      openNuriteo: "Open NURITEO",
      notIsolated:
        "The project can't run on this page. The embedding page must send the Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp headers.",
      githubDescription:
        "Opens the GitHub repository as a new project in your workspace and runs it in the browser. Opens in a new tab."
    },
    pages: {
      notFoundTitle: "Not found",
      notFoundDescription: "Check that the embed URL is correct.",
      mfaTitle: "Two-factor authentication required",
      mfaDescription: "Finish two-factor authentication in NURITEO, then refresh this page.",
      signInTitle: "Sign-in required",
      signInDescription:
        "This project is visible only to people who can view it. Sign in in a new tab, then refresh this page. Embeds on other sites may not receive your sign-in from the browser.",
      signIn: "Sign in",
      projectUnavailableTitle: "Can't open the project",
      serverBusy: "The server isn't responding right now. Refresh in a moment.",
      projectNotFoundTitle: "Project not found",
      projectNotFoundDescription: "The project doesn't exist or you don't have access to it.",
      githubTitle: "GitHub repository",
      exampleTitle: "Public example",
      exampleNotFoundTitle: "Example not found",
      exampleNotFoundDescription: "It was unpublished or its address changed.",
      exampleFailedTitle: "Couldn't load the example",
      exampleFailedDescription: "The server isn't responding right now. Refresh the page in a moment.",
      sharedTitle: "Shared project",
      sharedEmpty: "No files have been saved yet.",
      sharedSignInDescription:
        "This project is shared with organization members only. Open it in a new tab and sign in.",
      shareUnavailableTitle: "Can't open the share link",
      shareUnavailableDescription: "The link was revoked or has expired.",
      projectLoadFailedTitle: "Couldn't load the project"
    },
    entry: {
      embedCode: "Embed code",
      embedCodeCreate: "Create embed code",
      examplePanelTitle: "Embed",
      examplePanelDescription: "Put this example in docs or a blog. Visitors can view and run the code right away.",
      editor: "Editor",
      unsavedCopy: "Unsaved copy"
    },
    tooling: {
      eslintWorkerFailed: "Couldn't start the ESLint worker.",
      fixProblem: "{rule}: fix problem",
      disableRuleOnLine: "Disable {rule} for this line",
      fixAll: "Fix all auto-fixable ESLint problems",
      prettierWorkerFailed: "Couldn't start the Prettier worker.",
      prettierIgnored: "Not formatted because the file is listed in {path}.",
      prettierUnsupported: "Prettier can't format this file type.",
      prettierUnknownReply: "The Prettier worker sent an unknown reply.",
      configNotObject:
        "{path} can only be read when it exports an object directly. If it has imports or function calls, move it to .prettierrc (JSON).",
      configShared:
        "{path} points to a shared config package. The editor can't read shared configs, so the file wasn't formatted.",
      configToml: "{path} (TOML) can't be read yet. Move it to .prettierrc (JSON).",
      configInvalid: "Couldn't parse {path}. Check its syntax."
    }
  }
);
