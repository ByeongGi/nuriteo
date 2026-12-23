import { defineMessages } from "#src/i18n/define-messages.ts";

/** Account settings, notifications, invitations, repository import, help and the legacy redirect pages. */
export const accountPages = defineMessages(
  {
    tokens: {
      sectionTitle: "개인 토큰",
      sectionDescription:
        "명령줄 도구나 자동화가 비밀번호 대신 쓰는 열쇠입니다. 토큰을 가진 사람은 내 이름으로 작업할 수 있습니다.",
      processing: "처리 중…",
      rotate: {
        confirmLabel: "새 값 받기",
        description:
          "‘{name}’ 토큰의 지금 값은 바로 쓸 수 없게 됩니다. 새 값을 받아 이 토큰을 쓰던 곳에 모두 바꿔 넣으세요.",
        title: "토큰 값을 교체할까요?"
      },
      revoke: {
        confirmLabel: "토큰 폐기",
        description:
          "‘{name}’ 토큰을 쓰는 도구와 자동화가 바로 접근할 수 없게 됩니다. 폐기한 토큰은 되살릴 수 없습니다.",
        title: "토큰을 폐기할까요?"
      },
      issuedTitle: "지금 토큰을 복사하세요",
      issuedLead: "‘{name}’ 토큰은",
      issuedOnce: "지금 한 번만 표시됩니다.",
      issuedAfter: "이 화면을 벗어나면 토큰 값을 다시 확인할 수 없습니다.",
      copy: "토큰 복사",
      dismiss: "저장했으니 닫기",
      emptyTitle: "아직 토큰이 없습니다",
      emptyBody:
        "명령줄 도구나 자동화에서 프로젝트에 접근해야 할 때 만드세요. 브라우저에서만 작업한다면 필요하지 않습니다.",
      newToken: "새 토큰 만들기",
      listTitle: "만든 토큰",
      listDescription: "더 이상 쓰지 않는 토큰은 폐기하세요.",
      findLabel: "토큰 찾기",
      searchLabel: "토큰 검색",
      searchPlaceholder: "토큰 이름 검색",
      statusLabel: "토큰 상태",
      filterAll: "전체 {count}",
      filterActive: "사용 중 {count}",
      active: "사용 중",
      expired: "만료됨",
      revoked: "폐기됨",
      noMatchTitle: "조건에 맞는 토큰이 없습니다",
      noMatchBody: "다른 이름이나 상태로 찾아보세요.",
      clearFilters: "검색 조건 지우기",
      neverUsed: "아직 사용하지 않음",
      lastUsed: "마지막 사용 {date}",
      rotateAria: "{name} 토큰 교체",
      rotateButton: "교체",
      revokeAria: "{name} 토큰 폐기",
      revokeButton: "폐기",
      noScopes: "권한 없음",
      expiresOn: "{date} 만료",
      revokedOn: "{date} 폐기",
      presetScopes: {
        read: "읽기 전용 권한",
        development: "개발 권한",
        deployment: "개발과 게시 권한",
        administration: "모든 권한"
      },
      scopes: {
        "project:read": "프로젝트와 파일 보기",
        "project:write": "프로젝트 파일 수정",
        "project:publish": "공개 예제 게시",
        "project:manage": "프로젝트 설정과 권한 관리",
        "git:read": "Git 상태와 기록 보기",
        "git:write": "Git에 변경 사항 올리기"
      },
      presetOptions: {
        read: "읽기 전용",
        development: "개발 (권장)",
        deployment: "개발과 게시",
        administration: "모든 권한",
        custom: "직접 선택"
      },
      presetDescriptions: {
        read: "프로젝트와 Git 기록을 볼 수만 있습니다.",
        development: "프로젝트 파일과 Git을 읽고 고칠 수 있습니다.",
        deployment: "개발 권한에 더해 공개 예제를 게시할 수 있습니다.",
        administration: "프로젝트 설정과 멤버 권한까지 바꿀 수 있습니다. 꼭 필요할 때만 선택하세요.",
        custom: "아래에서 필요한 권한만 고르세요."
      },
      formDescription: "토큰 값은 만든 직후 한 번만 볼 수 있습니다.",
      nameLabel: "토큰 이름",
      nameDescription: "어디에 쓰는지 알아볼 수 있게 적으세요.",
      namePlaceholder: "예: 배포 자동화",
      scopeLabel: "권한",
      expiryLabel: "만료일",
      advanced: "세부 권한",
      selectedCount: "{count}개 선택",
      advancedLegend: "세부 권한 직접 선택",
      creating: "만드는 중…",
      create: "토큰 만들기",
      cancel: "취소",
      expiresInADay: "24시간 동안 쓸 수 있습니다",
      expiresInDays: "{days}일 뒤에 만료됩니다. 최대 1년까지 정할 수 있습니다.",
      expiryInvalid: "만료일은 오늘부터 1년 이내로 선택하세요.",
      scopesRequired: "권한을 하나 이상 선택하세요.",
      copied: "토큰을 복사했습니다. 비밀번호 관리자처럼 안전한 곳에 붙여 넣으세요.",
      copyFailed: "복사하지 못했습니다. 토큰 값을 선택해 직접 복사하세요.",
      revokedFeedback: "{name} 토큰을 폐기했습니다. 이 토큰으로는 더 이상 접근할 수 없습니다.",
      errors: {
        outcomeUnknown: "서버에서 작업을 완료했을 수 있습니다. 다시 시도하기 전에 토큰 목록을 새로고침하세요.",
        reauthenticate: "보안을 위해 다시 로그인한 뒤 토큰 작업을 다시 시도하세요.",
        forbidden: "이 토큰 작업을 수행할 권한이 없습니다.",
        conflict: "이미 만료되거나 폐기된 토큰이거나 프로젝트를 쓸 수 없는 상태입니다. 페이지를 새로고침하세요.",
        invalidInput: "이름, 권한, 만료일을 확인하세요. 관리자가 만료 기간을 더 짧게 제한했을 수 있습니다.",
        server: "서버 문제로 완료하지 못했습니다. 토큰 목록을 새로고침해 상태를 확인한 뒤 다시 시도하세요."
      }
    },
    identities: {
      title: "연결된 로그인",
      description: "NURITEO에 로그인할 때 쓰는 회사 계정입니다.",
      emptyTitle: "연결된 회사 계정이 없습니다",
      emptyBody:
        "지금은 이메일과 비밀번호로 로그인합니다. 로그인 화면에 회사 계정 버튼이 있다면, 그 버튼으로 로그인한 뒤 여기에서 확인할 수 있습니다.",
      footer: "마지막 남은 로그인 방법은 해제할 수 없습니다.",
      unlinkAria: "{provider} 연결 해제",
      unlink: "연결 해제",
      unlinking: "해제 중…",
      confirmTitle: "회사 계정 연결을 해제할까요?",
      confirmDescription:
        "{provider} 계정으로는 더 이상 로그인할 수 없습니다. 이메일과 비밀번호 같은 다른 로그인 방법이 있는지 먼저 확인하세요. 프로젝트와 파일은 그대로 남습니다.",
      fallbackProvider: "이 회사",
      linked: "{date} 연결",
      neverUsed: "{linked} · 아직 로그인에 쓰지 않음",
      lastSignIn: "{linked} · 마지막 로그인 {date}",
      unlinked: "{provider} 연결을 해제하고 세션을 안전하게 갱신했습니다.",
      lastMethod: "마지막 남은 로그인 방법이라 해제할 수 없습니다. 다른 로그인 방법을 먼저 준비하세요.",
      unlinkFailed: "연결을 해제하지 못했습니다. 다시 로그인한 뒤 시도하세요."
    },
    notificationPreferences: {
      title: "이메일 알림",
      description: "이메일로도 받을 소식을 고르세요. 알림함에는 선택과 관계없이 모두 도착합니다.",
      smtpMissing:
        "지금은 이메일이 발송되지 않습니다. 이 서버에 메일 발송이 아직 준비되지 않았습니다. 여기서 고른 내용은 저장되고, 준비되면 그대로 적용됩니다.",
      criticalLabel: "중요 보안",
      criticalDescription: "계정을 지키는 데 꼭 필요한 소식이라 끌 수 없습니다.",
      alwaysOn: "항상 받음",
      emails: {
        accountAccess: { label: "계정과 접근", description: "비밀번호, 2단계 인증, 멤버 권한이 바뀌었을 때" },
        collaboration: { label: "협업", description: "초대를 받거나 함께 쓰는 프로젝트가 바뀌었을 때" },
        operations: {
          label: "서버 운영",
          description: "서버 상태나 메일 발송에 문제가 생겼을 때. 서버 관리자에게만 보냅니다."
        }
      },
      saving: "저장 중…",
      save: "알림 설정 저장",
      saved: "알림 설정을 저장했습니다.",
      saveFailed: "알림 설정을 저장하지 못했습니다. 기존 설정은 유지됩니다.",
      outcomeUnknown: "저장이 완료됐을 수 있습니다. 다시 시도하기 전에 최신 상태를 확인하세요.",
      conflict: "다른 곳에서 설정이 변경됐습니다. 페이지를 새로고침해 최신 상태를 확인하세요."
    },
    notifications: {
      title: "알림",
      unreadCount: "읽지 않은 알림이 {count}개 있습니다.",
      emailSettings: "이메일 알림 설정",
      neverTitle: "아직 받은 알림이 없습니다",
      neverBody: "초대를 받거나 계정 보안에 변화가 생기면 여기에 알려 드립니다.",
      listLabel: "알림 목록",
      inbox: "받은 알림",
      archive: "보관함",
      noMatchHint: "다른 검색어나 분류로 찾아보세요.",
      notLoadedHint: "아직 불러오지 않은 알림에 있을 수 있습니다. 아래에서 더 불러오세요.",
      loadingMore: "불러오는 중…",
      loadMore: "알림 더 보기",
      archivedEmptyTitle: "보관한 알림이 없습니다",
      archivedEmptyBody: "받은 알림에서 ‘보관’을 누르면 여기로 옮겨집니다.",
      inboxEmptyTitle: "새 알림이 없습니다",
      inboxEmptyBody: "모두 정리했습니다. 이전 알림은 보관함에 있습니다.",
      findLabel: "알림 찾기",
      searchLabel: "알림 검색",
      searchPlaceholder: "제목이나 내용 검색",
      classificationLabel: "알림 분류",
      all: "전체",
      noMatchTitle: "조건에 맞는 알림이 없습니다",
      clearFilters: "검색 조건 지우기",
      newBadge: "새 알림",
      occurrences: "{count}번 발생",
      restore: "알림 복원",
      markRead: "읽음으로 표시",
      markUnread: "읽지 않음으로 표시",
      archiveAria: "알림 보관",
      archiveButton: "보관",
      classifications: {
        account_access: "계정",
        collaboration: "협업",
        critical_security: "보안",
        operations: "서버 운영"
      },
      actionStates: {
        canceled: "취소됨",
        pending: "할 일",
        resolved: "처리됨"
      },
      loadFailedTitle: "알림을 불러오지 못했습니다",
      loadFailedDescription: "받은 알림은 그대로 보관되어 있습니다. 잠시 후 다시 시도하세요.",
      errors: {
        outcomeUnknown: "변경이 저장되었을 수 있습니다. 페이지를 새로고침해 최신 상태를 확인하세요.",
        conflict: "이 알림이 다른 곳에서 변경되었습니다. 페이지를 새로고침해 최신 상태를 확인하세요.",
        server: "서버 문제로 완료하지 못했습니다. 알림은 그대로 있습니다. 잠시 후 다시 시도하세요."
      },
      copy: {
        tokenCreated: { summary: "직접 만든 토큰이 아니라면 바로 폐기하세요.", title: "새 토큰을 만들었습니다" },
        tokenRevoked: {
          summary: "이 토큰을 쓰던 도구와 자동화는 더 이상 접근할 수 없습니다.",
          title: "토큰을 폐기했습니다"
        },
        tokenRotated: {
          summary: "이전 값은 더 이상 쓸 수 없습니다. 이 토큰을 쓰던 곳에 새 값을 넣으세요.",
          title: "토큰 값을 교체했습니다"
        },
        mfaRequired: {
          action: "2단계 인증 켜기",
          summary: "관리자가 2단계 인증을 필수로 정했습니다. 기한 안에 켜지 않으면 다른 화면을 열 수 없습니다.",
          title: "2단계 인증을 켜야 합니다"
        },
        organizationInvited: {
          summary: "초대 메일의 링크를 열어 수락하거나 거절하세요.",
          title: "조직 워크스페이스에 초대받았습니다"
        },
        accountAccess: {
          summary: "직접 바꾼 것이 아니라면 관리자에게 알리세요.",
          title: "계정이나 접근 권한이 바뀌었습니다"
        },
        collaboration: { summary: "함께 쓰는 워크스페이스나 프로젝트를 확인하세요.", title: "협업 소식이 있습니다" },
        criticalSecurity: {
          summary: "직접 한 일이 아니라면 관리자에게 바로 알리세요.",
          title: "계정 보안을 확인하세요"
        },
        operations: { summary: "관리자 콘솔의 운영 현황을 확인하세요.", title: "서버 운영 소식이 있습니다" }
      }
    },
    invitation: {
      title: "워크스페이스 초대",
      loading: "워크스페이스 초대를 불러오는 중",
      panelTitle: "공유 워크스페이스에 참여하세요",
      panelDescription: "수락하면 이 조직의 워크스페이스가 내 목록에 추가됩니다. 거절한 초대는 다시 쓸 수 없습니다.",
      accept: "초대 수락",
      decline: "거절",
      goToWorkspaces: "내 워크스페이스로 가기",
      invalidTitle: "초대 링크가 올바르지 않습니다",
      invalidBody: "받은 링크 전체를 다시 열어 보세요. 그래도 안 되면 초대한 사람에게 새 링크를 요청하세요.",
      invalidToken: "초대 링크가 없거나 올바르지 않습니다."
    },
    workspaceCreate: {
      title: "공유 워크스페이스 만들기",
      back: "워크스페이스",
      description: "함께 일할 사람을 초대하고 프로젝트를 공유하는 공간입니다. 만든 사람이 소유자가 됩니다.",
      nameLabel: "워크스페이스 이름",
      namePlaceholder: "누리터 팀",
      slugLabel: "워크스페이스 주소",
      creating: "만드는 중…",
      create: "워크스페이스 만들기",
      slugRequired: "워크스페이스 주소를 입력하세요.",
      slugTooLong: "워크스페이스 주소는 63자 이하여야 합니다.",
      slugPattern: "워크스페이스 주소에는 영문 소문자, 숫자, 하이픈만 쓸 수 있습니다.",
      nameRequired: "워크스페이스 이름을 입력하세요.",
      nameTooLong: "워크스페이스 이름은 200자 이하여야 합니다.",
      checkInput: "입력값을 확인하세요."
    },
    openRepository: {
      githubTitle: "GitHub 저장소 열기",
      gitlabTitle: "GitLab 저장소 열기",
      formTitle: "저장소로 새 프로젝트 만들기",
      formDescription: "저장소 내용을 가져와 새 프로젝트를 만든 뒤 스튜디오를 엽니다. 원래 저장소는 바뀌지 않습니다.",
      noWorkspaces: "프로젝트를 만들 수 있는 워크스페이스가 없습니다.",
      viewWorkspaces: "워크스페이스 보기",
      workspaceLabel: "워크스페이스",
      nameLabel: "프로젝트 이름",
      slugLabel: "프로젝트 주소",
      slugDescription: "영문 소문자, 숫자, 하이픈(-)만 쓸 수 있습니다.",
      signInToContinue: "로그인하고 계속",
      opening: "저장소를 가져오는 중…",
      open: "프로젝트 만들고 열기",
      repository: "저장소",
      branchAndPath: "브랜치·경로",
      defaultBranch: "기본 브랜치 전체",
      invalidRouteTitle: "저장소 주소를 확인하세요",
      invalidRouteDescription: "저장소 주소 형식이 올바르지 않습니다. {example} 형식으로 열어 주세요.",
      examples: {
        github: "/github/<소유자>/<저장소>/tree/<브랜치>/<폴더>",
        gitlab: "/gitlab/<그룹>/<저장소>/-/tree/<브랜치>/<폴더>"
      },
      workspacesUnavailableTitle: "워크스페이스를 일시적으로 사용할 수 없습니다",
      workspacesUnavailableDescription: "워크스페이스 목록을 불러오지 못했습니다. 잠시 후 다시 시도하세요.",
      errors: {
        unsupportedPath:
          "저장소에 Studio가 열 수 없는 경로의 파일이 있습니다. 파일 경로는 {limits}까지 열 수 있습니다. 주소 끝에 /tree/<브랜치>/<폴더>를 붙여 필요한 폴더만 열어 보세요.",
        invalidInput: "프로젝트 이름과 주소를 확인하고 다시 시도하세요.",
        generic: "저장소를 가져오지 못했습니다. 잠시 후 다시 시도하세요.",
        outcomeUnknown: "프로젝트가 만들어졌을 수 있습니다. 워크스페이스에서 먼저 확인한 뒤 다시 시도하세요.",
        signedOut: "세션이 종료되어 로그아웃되었습니다. 다시 로그인한 뒤 시도하세요.",
        forbidden: "이 워크스페이스에 프로젝트를 만들 권한이 없습니다. 다른 워크스페이스를 고르세요.",
        notFound:
          "저장소나 브랜치·태그·폴더를 찾을 수 없습니다. 주소를 확인하세요. 비공개 저장소라면 프로젝트 설정의 Git 연동에서 계정을 먼저 연결하세요.",
        slugTaken: "이미 있는 프로젝트 주소입니다. 주소를 바꾸거나 다른 워크스페이스를 고르세요.",
        tooLarge:
          "저장소가 너무 커서 가져올 수 없습니다. Studio는 {limits}까지 엽니다. 주소 끝에 /tree/<브랜치>/<폴더>를 붙여 필요한 폴더만 열어 보세요.",
        rateLimited: "Git 호스트의 요청 한도에 도달했습니다. 잠시 후 다시 시도하세요.",
        timeout: "저장소를 가져오는 데 시간이 너무 오래 걸렸습니다. 필요한 폴더만 열거나 잠시 후 다시 시도하세요."
      }
    },
    help: {
      title: "도움말",
      description: "NURITEO로 프로젝트를 만들고, 브라우저에서 편집하고 실행하고, 저장하고 공유하는 방법입니다.",
      topicsLabel: "도움말 주제",
      tourTitle: "Studio 둘러보기",
      tourDescription: "처음 Studio를 열 때 나온 안내를 다시 볼 수 있습니다.",
      tourReset: "Studio 둘러보기 다시 보기",
      tourResetDone: "다음에 Studio를 열면 둘러보기가 다시 나옵니다.",
      tourResetHint: "Studio 안에서는 ⋯ 메뉴의 ‘Studio 둘러보기’로 바로 볼 수 있습니다.",
      topicTitle: "{title} · 도움말",
      tocLabel: "도움말 목차",
      home: "도움말 처음으로"
    },
    legacy: {
      accessTokensTitle: "액세스 토큰",
      projectsTitle: "프로젝트",
      projectSettingsTitle: "프로젝트 설정",
      newWorkspaceTitle: "워크스페이스 추가",
      workspacesTitle: "워크스페이스",
      workspaceUnavailableTitle: "워크스페이스를 확인할 수 없습니다",
      workspaceUnavailableDescription: "기존 조직 주소를 현재 워크스페이스 주소로 연결하지 못했습니다.",
      teamsTitle: "워크스페이스 팀",
      teamsLoading: "팀 정보를 불러오는 중",
      teamsUnavailableTitle: "팀 주소를 연결할 수 없습니다",
      teamsUnavailableDescription: "기존 조직 주소를 현재 워크스페이스 팀 주소로 연결하지 못했습니다."
    }
  },
  {
    tokens: {
      sectionTitle: "Personal tokens",
      sectionDescription:
        "Keys that command-line tools and automation use instead of your password. Anyone holding a token can act as you.",
      processing: "Working…",
      rotate: {
        confirmLabel: "Get new value",
        description:
          "The current value of ‘{name}’ stops working right away. Get the new value and replace it everywhere this token is used.",
        title: "Rotate this token?"
      },
      revoke: {
        confirmLabel: "Revoke token",
        description: "Tools and automation using ‘{name}’ lose access right away. A revoked token can't be restored.",
        title: "Revoke this token?"
      },
      issuedTitle: "Copy your token now",
      issuedLead: "The token ‘{name}’ is",
      issuedOnce: "shown only this once.",
      issuedAfter: "Once you leave this screen, you can't see its value again.",
      copy: "Copy token",
      dismiss: "I've saved it, close",
      emptyTitle: "No tokens yet",
      emptyBody:
        "Create one when a command-line tool or automation needs to reach your projects. You don't need one if you only work in the browser.",
      newToken: "New token",
      listTitle: "Your tokens",
      listDescription: "Revoke tokens you no longer use.",
      findLabel: "Find tokens",
      searchLabel: "Search tokens",
      searchPlaceholder: "Search by token name",
      statusLabel: "Token status",
      filterAll: "All {count}",
      filterActive: "Active {count}",
      active: "Active",
      expired: "Expired",
      revoked: "Revoked",
      noMatchTitle: "No matching tokens",
      noMatchBody: "Try another name or status.",
      clearFilters: "Clear filters",
      neverUsed: "Never used",
      lastUsed: "Last used {date}",
      rotateAria: "Rotate token {name}",
      rotateButton: "Rotate",
      revokeAria: "Revoke token {name}",
      revokeButton: "Revoke",
      noScopes: "No permissions",
      expiresOn: "Expires {date}",
      revokedOn: "Revoked {date}",
      presetScopes: {
        read: "Read-only access",
        development: "Development access",
        deployment: "Development and publishing access",
        administration: "Full access"
      },
      scopes: {
        "project:read": "View projects and files",
        "project:write": "Edit project files",
        "project:publish": "Publish public examples",
        "project:manage": "Manage project settings and access",
        "git:read": "View Git status and history",
        "git:write": "Push changes to Git"
      },
      presetOptions: {
        read: "Read-only",
        development: "Development (recommended)",
        deployment: "Development and publishing",
        administration: "Full access",
        custom: "Choose manually"
      },
      presetDescriptions: {
        read: "Can only view projects and Git history.",
        development: "Can read and change project files and Git.",
        deployment: "Development access, plus publishing public examples.",
        administration: "Can also change project settings and member access. Choose this only when you need it.",
        custom: "Pick only the permissions you need below."
      },
      formDescription: "You can see the token value only once, right after you create it.",
      nameLabel: "Token name",
      nameDescription: "Name it so you can tell where it's used.",
      namePlaceholder: "e.g. Deploy automation",
      scopeLabel: "Permissions",
      expiryLabel: "Expires on",
      advanced: "Detailed permissions",
      selectedCount: "{count} selected",
      advancedLegend: "Choose detailed permissions",
      creating: "Creating…",
      create: "Create token",
      cancel: "Cancel",
      expiresInADay: "Usable for 24 hours",
      expiresInDays: "Expires in {days} days. You can choose up to one year.",
      expiryInvalid: "Choose an expiry date within one year from today.",
      scopesRequired: "Choose at least one permission.",
      copied: "Token copied. Paste it somewhere safe, like a password manager.",
      copyFailed: "Couldn't copy. Select the token value and copy it yourself.",
      revokedFeedback: "Revoked {name}. It can no longer be used for access.",
      errors: {
        outcomeUnknown: "The server may have finished the change. Refresh the token list before trying again.",
        reauthenticate: "For security, sign in again and retry the token action.",
        forbidden: "You don't have permission to do this with the token.",
        conflict: "The token is already expired or revoked, or the project can't be used right now. Refresh the page.",
        invalidInput:
          "Check the name, permissions and expiry date. An administrator may have set a shorter maximum lifetime.",
        server: "A server problem stopped this. Refresh the token list to check its state, then try again."
      }
    },
    identities: {
      title: "Linked sign-ins",
      description: "Company accounts you use to sign in to NURITEO.",
      emptyTitle: "No company accounts linked",
      emptyBody:
        "You sign in with email and password for now. If the sign-in screen shows a company account button, sign in with it and it will appear here.",
      footer: "You can't unlink your last remaining sign-in method.",
      unlinkAria: "Unlink {provider}",
      unlink: "Unlink",
      unlinking: "Unlinking…",
      confirmTitle: "Unlink this company account?",
      confirmDescription:
        "You will no longer be able to sign in with your {provider} account. First make sure you have another way to sign in, such as email and password. Your projects and files stay as they are.",
      fallbackProvider: "company",
      linked: "Linked {date}",
      neverUsed: "{linked} · Not used to sign in yet",
      lastSignIn: "{linked} · Last sign-in {date}",
      unlinked: "Unlinked {provider} and refreshed your session safely.",
      lastMethod: "This is your last sign-in method, so it can't be unlinked. Set up another way to sign in first.",
      unlinkFailed: "Couldn't unlink. Sign in again and try once more."
    },
    notificationPreferences: {
      title: "Email notifications",
      description: "Choose what you also want by email. Everything still arrives in your inbox, whatever you choose.",
      smtpMissing:
        "Email isn't being sent right now: this server isn't set up to send mail yet. Your choices are saved and apply once it is.",
      criticalLabel: "Critical security",
      criticalDescription: "These are essential to keeping your account safe, so they can't be turned off.",
      alwaysOn: "Always on",
      emails: {
        accountAccess: {
          label: "Account and access",
          description: "When your password, two-step verification or member permissions change"
        },
        collaboration: { label: "Collaboration", description: "When you're invited or a shared project changes" },
        operations: {
          label: "Server operations",
          description: "When there's a problem with server health or mail delivery. Sent to server administrators only."
        }
      },
      saving: "Saving…",
      save: "Save notification settings",
      saved: "Notification settings saved.",
      saveFailed: "Couldn't save notification settings. Your previous settings are kept.",
      outcomeUnknown: "The save may have gone through. Check the latest state before trying again.",
      conflict: "Settings were changed elsewhere. Refresh the page to see the latest state."
    },
    notifications: {
      title: "Notifications",
      unreadCount: "You have {count} unread notifications.",
      emailSettings: "Email notification settings",
      neverTitle: "No notifications yet",
      neverBody: "We'll let you know here when you're invited or something changes in your account security.",
      listLabel: "Notification lists",
      inbox: "Inbox",
      archive: "Archive",
      noMatchHint: "Try another search or category.",
      notLoadedHint: "It may be in notifications not loaded yet. Load more below.",
      loadingMore: "Loading…",
      loadMore: "Show more notifications",
      archivedEmptyTitle: "No archived notifications",
      archivedEmptyBody: "Notifications you archive from your inbox move here.",
      inboxEmptyTitle: "No new notifications",
      inboxEmptyBody: "You're all caught up. Older notifications are in the archive.",
      findLabel: "Find notifications",
      searchLabel: "Search notifications",
      searchPlaceholder: "Search titles or content",
      classificationLabel: "Notification category",
      all: "All",
      noMatchTitle: "No matching notifications",
      clearFilters: "Clear filters",
      newBadge: "New",
      occurrences: "Happened {count} times",
      restore: "Restore",
      markRead: "Mark as read",
      markUnread: "Mark as unread",
      archiveAria: "Archive notification",
      archiveButton: "Archive",
      classifications: {
        account_access: "Account",
        collaboration: "Collaboration",
        critical_security: "Security",
        operations: "Server operations"
      },
      actionStates: {
        canceled: "Canceled",
        pending: "To do",
        resolved: "Done"
      },
      loadFailedTitle: "Couldn't load notifications",
      loadFailedDescription: "Your notifications are still kept. Try again in a moment.",
      errors: {
        outcomeUnknown: "The change may have been saved. Refresh the page to see the latest state.",
        conflict: "This notification was changed elsewhere. Refresh the page to see the latest state.",
        server: "A server problem stopped this. Your notification is unchanged. Try again in a moment."
      },
      copy: {
        tokenCreated: {
          summary: "If you didn't create this token, revoke it right away.",
          title: "A new token was created"
        },
        tokenRevoked: {
          summary: "Tools and automation that used this token can no longer get in.",
          title: "A token was revoked"
        },
        tokenRotated: {
          summary: "The old value no longer works. Put the new value wherever this token is used.",
          title: "A token value was rotated"
        },
        mfaRequired: {
          action: "Turn on two-step verification",
          summary:
            "An administrator made two-step verification required. If you don't turn it on in time, other screens won't open.",
          title: "Two-step verification is required"
        },
        organizationInvited: {
          summary: "Open the link in the invitation email to accept or decline.",
          title: "You're invited to an organization workspace"
        },
        accountAccess: {
          summary: "If you didn't make this change, tell an administrator.",
          title: "Your account or access changed"
        },
        collaboration: { summary: "Check your shared workspaces and projects.", title: "There's collaboration news" },
        criticalSecurity: {
          summary: "If this wasn't you, tell an administrator right away.",
          title: "Check your account security"
        },
        operations: {
          summary: "Check operations status in the admin console.",
          title: "There's server operations news"
        }
      }
    },
    invitation: {
      title: "Workspace invitation",
      loading: "Loading workspace invitation",
      panelTitle: "Join a shared workspace",
      panelDescription:
        "If you accept, this organization's workspace is added to your list. A declined invitation can't be used again.",
      accept: "Accept invitation",
      decline: "Decline",
      goToWorkspaces: "Go to my workspaces",
      invalidTitle: "This invitation link isn't valid",
      invalidBody:
        "Open the full link you received again. If it still doesn't work, ask the person who invited you for a new link.",
      invalidToken: "The invitation link is missing or invalid."
    },
    workspaceCreate: {
      title: "Create a shared workspace",
      back: "Workspaces",
      description: "A space to invite people you work with and share projects. Whoever creates it becomes the owner.",
      nameLabel: "Workspace name",
      namePlaceholder: "Nuriteo team",
      slugLabel: "Workspace address",
      creating: "Creating…",
      create: "Create workspace",
      slugRequired: "Enter a workspace address.",
      slugTooLong: "The workspace address must be 63 characters or fewer.",
      slugPattern: "The workspace address can only use lowercase letters, digits and hyphens.",
      nameRequired: "Enter a workspace name.",
      nameTooLong: "The workspace name must be 200 characters or fewer.",
      checkInput: "Check what you entered."
    },
    openRepository: {
      githubTitle: "Open a GitHub repository",
      gitlabTitle: "Open a GitLab repository",
      formTitle: "Create a project from a repository",
      formDescription:
        "Imports the repository into a new project and opens the studio. The original repository isn't changed.",
      noWorkspaces: "You have no workspace where you can create projects.",
      viewWorkspaces: "View workspaces",
      workspaceLabel: "Workspace",
      nameLabel: "Project name",
      slugLabel: "Project address",
      slugDescription: "Only lowercase letters, digits and hyphens (-).",
      signInToContinue: "Sign in to continue",
      opening: "Importing repository…",
      open: "Create and open project",
      repository: "Repository",
      branchAndPath: "Branch and path",
      defaultBranch: "Whole default branch",
      invalidRouteTitle: "Check the repository address",
      invalidRouteDescription: "The repository address isn't in a valid format. Open it as {example}.",
      examples: {
        github: "/github/<owner>/<repository>/tree/<branch>/<folder>",
        gitlab: "/gitlab/<group>/<repository>/-/tree/<branch>/<folder>"
      },
      workspacesUnavailableTitle: "Workspaces are temporarily unavailable",
      workspacesUnavailableDescription: "Couldn't load your workspaces. Try again in a moment.",
      errors: {
        unsupportedPath:
          "The repository has files at paths Studio can't open. File paths can be up to {limits}. Add /tree/<branch>/<folder> to the end of the URL to open only the folder you need.",
        invalidInput: "Check the project name and address, then try again.",
        generic: "Couldn't import the repository. Try again in a moment.",
        outcomeUnknown: "The project may have been created. Check the workspace before trying again.",
        signedOut: "Your session ended and you were signed out. Sign in again and retry.",
        forbidden: "You can't create projects in this workspace. Choose another workspace.",
        notFound:
          "Couldn't find the repository, or the branch, tag or folder. Check the address. For a private repository, connect your account first under Git integration in project settings.",
        slugTaken: "That project address is already taken. Change it or choose another workspace.",
        tooLarge:
          "The repository is too large to import. Studio opens up to {limits}. Add /tree/<branch>/<folder> to the end of the URL to open only the folder you need.",
        rateLimited: "The Git host's request limit was reached. Try again in a moment.",
        timeout: "Importing the repository took too long. Open only the folder you need, or try again in a moment."
      }
    },
    help: {
      title: "Help",
      description: "How to create projects with NURITEO, edit and run them in the browser, and save and share them.",
      topicsLabel: "Help topics",
      tourTitle: "Studio tour",
      tourDescription: "See the guide shown the first time you opened the Studio again.",
      tourReset: "Show the Studio tour again",
      tourResetDone: "The tour will show the next time you open Studio.",
      tourResetHint: "Inside Studio, choose ‘Studio tour’ from the ⋯ menu to see it any time.",
      topicTitle: "{title} · Help",
      tocLabel: "Help contents",
      home: "Help home"
    },
    legacy: {
      accessTokensTitle: "Access tokens",
      projectsTitle: "Projects",
      projectSettingsTitle: "Project settings",
      newWorkspaceTitle: "Add workspace",
      workspacesTitle: "Workspaces",
      workspaceUnavailableTitle: "Couldn't find the workspace",
      workspaceUnavailableDescription: "Couldn't link the old organization address to its current workspace address.",
      teamsTitle: "Workspace teams",
      teamsLoading: "Loading team details",
      teamsUnavailableTitle: "Couldn't link the team address",
      teamsUnavailableDescription: "Couldn't link the old organization address to its current workspace team address."
    }
  }
);
