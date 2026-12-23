import { defineMessages } from "#src/i18n/define-messages.ts";

/** Workspace pages: members, invitations, teams, workspace settings and project settings. */
export const workspacePages = defineMessages(
  {
    common: {
      dateLocale: "ko-KR",
      checkInput: "입력값을 확인하세요.",
      saving: "저장 중…",
      saveName: "이름 저장",
      creating: "만드는 중…",
      deleting: "삭제하는 중…",
      me: "나",
      noSearchResults: "검색 결과가 없습니다",
      tryAgainLater: "잠시 후 다시 시도하세요.",
      loadingContent: "내용을 불러오는 중",
      inviteMember: "멤버 초대",
      selectMember: "멤버 선택",
      workspaceMember: "워크스페이스 멤버",
      searchByName: "이름으로 검색",
      searchByNameOrAddress: "이름 또는 주소로 검색"
    },
    roles: {
      member: "멤버",
      owner: "소유자",
      help: "멤버는 허용된 프로젝트에서 일합니다. 소유자는 모든 프로젝트와 멤버, 팀을 관리합니다.",
      selectRole: "역할을 선택하세요."
    },
    members: {
      title: "멤버",
      descriptionOwner: "함께 일하는 사람과 역할을 관리합니다.",
      descriptionMember: "함께 일하는 사람을 확인합니다. 초대와 역할 변경은 소유자가 할 수 있습니다.",
      tabInvitations: "초대 내역",
      tabsLabel: "멤버 관리 메뉴",
      loadFailed: "멤버를 불러올 수 없습니다",
      filterLabel: "멤버 검색 및 필터",
      searchLabel: "멤버 검색",
      roleFilter: "역할 필터",
      allRoles: "모든 역할",
      visibleCount: "전체 {total}명 중 {visible}명",
      noMatchTitle: "조건에 맞는 멤버가 없습니다",
      noMatchDescription: "검색어를 지우거나 다른 역할을 선택하세요.",
      csvNote: "이름, 역할, 계정 ID를 파일로 저장할 수 있습니다. 이메일은 포함되지 않습니다.",
      exportCsv: "CSV 내보내기",
      countTitle: "멤버 {count}명",
      listLabel: "워크스페이스 멤버"
    },
    memberDetail: {
      metadataTitle: "멤버 정보",
      loadFailed: "멤버 정보를 불러올 수 없습니다",
      selfRoleNotice: "내 역할은 직접 바꿀 수 없습니다. 다른 소유자에게 요청하세요.",
      ownerOnlyNotice: "역할 변경과 제외는 소유자가 할 수 있습니다.",
      selfTitle: "{name} (나)",
      roleTitle: "역할: {role}",
      accountId: "계정 ID",
      roleSection: "역할",
      saveRole: "역할 저장",
      workspaceRole: "워크스페이스 역할",
      roleSaved: "역할을 저장했습니다.",
      removeTitle: "워크스페이스에서 제외",
      removeDescription:
        "이 워크스페이스와 공유 프로젝트를 더 이상 열 수 없게 됩니다. 다시 참여하려면 새로 초대해야 합니다.",
      removing: "제외하는 중…",
      removeMember: "멤버 제외",
      removeConfirmTitle: "{name} 님을 제외할까요?",
      removeConfirmDescription:
        "워크스페이스와 공유 프로젝트 접근 권한이 바로 사라집니다. 다시 참여하려면 새 초대가 필요합니다."
    },
    invitationLink: {
      title: "초대 링크를 만들었습니다",
      description:
        "아직 전달되지 않았습니다. 이 링크는 화면을 떠나면 다시 볼 수 없으니 지금 복사해 초대할 사람에게 보내세요.",
      copy: "링크 복사",
      copied: "복사했습니다. 초대할 사람에게 직접 전달하세요.",
      copyFailed: "복사하지 못했습니다. 링크를 선택해 직접 복사하세요."
    },
    invitations: {
      metadataTitle: "초대 내역",
      loadFailed: "초대 내역을 불러올 수 없습니다",
      status: {
        accepted: "수락함",
        declined: "거절함",
        expired: "만료됨",
        pending: "수락 대기",
        revoked: "취소됨",
        superseded: "새 초대로 바뀜"
      },
      filterLabel: "초대 표시 범위",
      filterPending: "수락 대기 {count}",
      filterAll: "전체 {count}",
      inviteAction: "멤버 초대하기",
      emptyTitle: "수락을 기다리는 초대가 없습니다",
      emptyDescription: "누리터 계정이 있는 사람을 이메일로 초대하면 수락할 때까지 여기에 표시됩니다.",
      reissueNote: "다시 발급하면 이전 링크는 쓸 수 없게 됩니다.",
      countTitle: "초대 {count}건",
      listLabel: "워크스페이스 초대",
      unknownAccount: "계정 {id}",
      reissue: "다시 발급",
      revoke: "초대 취소",
      rowMeta: "{created} 초대 · {expires} 만료",
      rowName: "{name} · {role}로 초대",
      reissuedByEmail: "새 초대 이메일을 보내도록 예약했습니다. 이전 링크는 더 이상 쓸 수 없습니다.",
      revoked: "초대를 취소했습니다. 보낸 링크는 더 이상 쓸 수 없습니다."
    },
    invite: {
      title: "멤버 초대",
      description: "{workspace}에서 함께 일할 사람을 한 명씩 초대합니다.",
      loadFailed: "초대 화면을 불러올 수 없습니다",
      loadFailedDescription: "워크스페이스와 초대 권한을 확인하지 못했습니다.",
      emailLabel: "초대할 이메일",
      emailDescription: "초대할 사람이 누리터 로그인에 쓰는 이메일을 입력하세요. 계정이 없으면 초대할 수 없습니다.",
      emailRequired: "초대할 이메일을 입력하세요.",
      roleLabel: "역할",
      inviting: "초대하는 중…",
      submit: "초대하기",
      emailQueued: "초대 이메일을 보내도록 예약했습니다. 수락 여부는 초대 내역에서 확인하세요."
    },
    workspaceSettings: {
      title: "워크스페이스 설정",
      workspaceId: "워크스페이스 ID (API 요청에 사용)",
      personalTitle: "{name} 개인 워크스페이스",
      personalDescription: "내 계정과 함께 만들어진 공간입니다. 나만 열 수 있고 다른 사람을 초대할 수 없습니다.",
      personalHint: "다른 사람과 함께 작업하려면 공유 워크스페이스를 만드세요.",
      createShared: "공유 워크스페이스 만들기",
      slugDescription: "워크스페이스 주소 {slug}",
      ownerCanRename: "워크스페이스 이름은 소유자가 바꿀 수 있습니다.",
      archived: "보관된 워크스페이스",
      viewMembers: "멤버 보기",
      accessTitle: "접근할 수 있는 사람",
      accessDescription: "초대된 멤버만 이 워크스페이스를 열 수 있습니다.",
      accessNote: "멤버별로 볼 수 있는 프로젝트는 각 프로젝트의 접근 권한이나 팀에서 정합니다.",
      nameTitle: "워크스페이스 이름",
      nameDescription: "모든 멤버에게 이 이름으로 보입니다. 워크스페이스 주소({slug})는 바꿀 수 없습니다.",
      nameSaved: "워크스페이스 이름을 저장했습니다.",
      nameRequired: "워크스페이스 이름을 입력하세요.",
      nameTooLong: "워크스페이스 이름은 200자 이하여야 합니다."
    },
    teams: {
      title: "팀",
      loadFailed: "팀을 불러올 수 없습니다",
      errors: {
        forbidden: "이 팀 작업을 수행할 권한이 없습니다.",
        stale: "팀 정보가 변경되었거나 처리 결과를 확인할 수 없습니다. 최신 정보를 불러온 뒤 다시 시도하세요.",
        conflict: "이미 사용 중인 값이거나 팀 정보가 변경되었습니다.",
        invalid: "입력값이 올바르지 않습니다. 내용을 확인해 주세요.",
        generic: "팀 요청을 완료하지 못했습니다. 서비스 상태를 확인하고 다시 시도하세요."
      },
      roles: {
        member: "팀원",
        maintainer: "팀 관리자"
      },
      directory: {
        newTeam: "새 팀",
        description: "여러 멤버에게 프로젝트 권한을 한 번에 줄 때 팀을 사용합니다.",
        searchLabel: "팀 검색",
        visibleCount: "전체 {total}개 중 {visible}개",
        emptyCreateTitle: "첫 팀을 만들어 보세요",
        emptyCreateDescription: "팀에 멤버를 모으고 프로젝트를 연결하면 팀원 모두가 같은 권한을 받습니다.",
        emptyViewTitle: "볼 수 있는 팀이 없습니다",
        emptyViewDescription: "팀은 소유자가 만들 수 있습니다. 속한 팀이 생기면 여기에 표시됩니다.",
        noResultsDescription: "다른 이름이나 주소로 검색하세요.",
        countTitle: "팀 {count}개",
        listLabel: "워크스페이스 팀"
      },
      layout: {
        tabMembers: "멤버",
        tabProjects: "프로젝트 접근",
        tabSettings: "팀 설정",
        tabsLabel: "팀 관리 메뉴"
      },
      create: {
        title: "새 팀",
        description: "팀을 만든 다음 멤버를 추가하고 프로젝트를 연결합니다.",
        loadFailed: "새 팀 화면을 불러올 수 없습니다",
        loadFailedDescription: "팀 생성 권한을 확인하지 못했습니다.",
        nameLabel: "팀 이름",
        namePlaceholder: "프론트엔드",
        slugLabel: "팀 주소",
        submit: "팀 만들기",
        slugRequired: "팀 주소를 입력하세요.",
        slugTooLong: "팀 주소는 63자 이하여야 합니다.",
        nameRequired: "팀 이름을 입력하세요.",
        nameTooLong: "팀 이름은 200자 이하여야 합니다."
      },
      members: {
        metadataTitle: "팀 멤버",
        loadFailed: "팀 멤버를 불러올 수 없습니다",
        unknownMember: "이름을 확인할 수 없는 멤버",
        allInTeam: "워크스페이스의 모든 멤버가 이 팀에 있습니다.",
        inviteHint: " 더 추가하려면 먼저 워크스페이스에 초대하세요.",
        title: "멤버",
        description: "팀원은 팀에 연결된 프로젝트를 함께 쓰고, 팀 관리자는 팀 이름과 멤버도 관리합니다.",
        addMember: "멤버 추가",
        teamRole: "팀 역할",
        searchLabel: "팀 멤버 검색",
        countTitle: "팀 멤버 {count}명",
        listLabel: "팀 멤버",
        removeFromTeam: "팀에서 제외",
        removeDescription:
          "이 팀을 통해 받은 프로젝트 권한이 바로 사라집니다. 워크스페이스 멤버 자격은 유지되며 나중에 다시 추가할 수 있습니다.",
        removeTitle: "팀에서 제외할까요?",
        removeNamedTitle: "{name} 님을 팀에서 제외할까요?",
        noResultsDescription: "다른 이름으로 검색하세요.",
        emptyTitle: "아직 팀에 멤버가 없습니다",
        emptyManage: "위에서 멤버를 선택해 추가하세요. 추가된 사람은 팀의 프로젝트 권한을 바로 받습니다.",
        emptyView: "팀 관리자나 소유자가 멤버를 추가할 수 있습니다.",
        rowRoleLabel: "{name} 팀 역할",
        rowRemoveLabel: "{name} 팀에서 제외",
        remove: "제외",
        added: "팀 멤버를 추가했습니다.",
        roleSaved: "팀 멤버 역할을 저장했습니다.",
        removed: "팀에서 멤버를 제외했습니다.",
        selectTeamRole: "팀 역할을 선택하세요.",
        selectWorkspaceMember: "워크스페이스 멤버를 선택하세요."
      },
      projects: {
        metadataTitle: "팀 프로젝트 접근",
        loadFailed: "프로젝트 접근을 불러올 수 없습니다",
        unknownProject: "보관되었거나 볼 수 없는 프로젝트",
        newProject: "새 프로젝트",
        title: "프로젝트 접근",
        description: "연결한 프로젝트의 권한을 팀원 모두가 함께 받습니다. {help}",
        connect: "프로젝트 연결",
        projectLabel: "프로젝트",
        selectProject: "프로젝트 선택",
        projectRole: "프로젝트 권한",
        searchLabel: "연결된 프로젝트 검색",
        emptyTitle: "연결된 프로젝트가 없습니다",
        allConnected: "워크스페이스의 모든 활성 프로젝트가 연결되어 있습니다.",
        countTitle: "연결된 프로젝트 {count}개",
        listLabel: "팀 프로젝트 권한",
        rowRoleLabel: "{name} 권한",
        rowDisconnectLabel: "{name} 연결 해제",
        disconnect: "연결 해제",
        disconnectDescription:
          "팀원이 이 팀을 통해 받은 프로젝트 권한이 바로 사라집니다. 프로젝트는 그대로 남고 나중에 다시 연결할 수 있습니다.",
        disconnectTitle: "연결을 해제할까요?",
        disconnectNamedTitle: "{name} 연결을 해제할까요?",
        emptyNoManage: "소유자가 프로젝트를 연결하면 여기에 표시됩니다.",
        emptyNoProjects: "워크스페이스에 아직 프로젝트가 없습니다. 프로젝트를 만든 다음 이 팀에 연결하세요.",
        emptyPick: "위에서 프로젝트와 권한을 선택해 연결하세요.",
        connected: "프로젝트를 연결했습니다. 팀원이 바로 사용할 수 있습니다.",
        roleSaved: "프로젝트 권한을 저장했습니다.",
        disconnected: "프로젝트 연결을 해제했습니다.",
        selectProjectRole: "프로젝트 역할을 선택하세요.",
        projectRequired: "프로젝트를 선택하세요."
      },
      settings: {
        title: "팀 설정",
        loadFailed: "팀 설정을 불러올 수 없습니다",
        nameTitle: "팀 이름",
        nameDescription: "팀 주소({slug})는 바꿀 수 없습니다.",
        nameLabel: "이름",
        nameSaved: "팀 이름을 저장했습니다.",
        deleteTitle: "팀 삭제",
        deleteDescription:
          "팀원 구성과 팀으로 받은 프로젝트 권한이 사라지고 되돌릴 수 없습니다. 프로젝트와 워크스페이스 멤버는 그대로 남습니다.",
        deleteConfirmTitle: "{name} 팀을 삭제할까요?",
        deleteConfirmDescription:
          "팀원 구성과 팀으로 받은 프로젝트 권한이 바로 사라집니다. 이 작업은 되돌릴 수 없습니다."
      }
    },
    project: {
      unavailableTitle: "프로젝트를 열 수 없음 · NURITEO",
      openStudio: "Studio 열기",
      back: "프로젝트",
      archivedDescription: "{slug} · 보관됨",
      tabsLabel: "프로젝트 관리 메뉴",
      tabs: {
        general: "일반",
        history: "버전과 복구",
        access: "접근 권한",
        share: "공유",
        tokens: "토큰",
        runtime: "실행 환경",
        danger: "보관과 삭제"
      },
      settingsTitle: "프로젝트 설정",
      history: {
        title: "버전과 복구",
        description: "이름을 붙여 남긴 버전이나 자동으로 저장된 복구 지점으로 되돌립니다."
      },
      git: {
        title: "Git 연결",
        description: "외부 Git 저장소와 프로젝트 파일을 주고받습니다."
      },
      share: {
        title: "공유 링크",
        description: "링크만으로 이 프로젝트를 읽기 전용으로 보여 줍니다. 멤버 권한과는 따로 관리됩니다.",
        adminRequiredTitle: "관리 권한이 필요합니다",
        adminRequiredDescription:
          "공유 링크는 프로젝트 관리 권한이 있는 사람만 만들고 폐기할 수 있습니다. 프로젝트 관리자에게 요청하세요."
      },
      tokens: {
        title: "프로젝트 토큰",
        description: "CI나 스크립트가 이 프로젝트에만 접근할 때 쓰는 토큰입니다."
      },
      general: {
        title: "일반 설정",
        nameTitle: "프로젝트 이름",
        nameDescription: "프로젝트 목록과 Studio에 표시됩니다. 프로젝트 주소({slug})는 바꿀 수 없습니다.",
        infoTitle: "프로젝트 정보",
        template: "템플릿",
        workspace: "워크스페이스",
        createdAt: "만든 날",
        updatedAt: "최근 변경",
        origin: "원본",
        duplicateTitle: "프로젝트 복제",
        duplicateDescription:
          "마지막으로 저장한 파일과 템플릿으로 새 프로젝트를 만듭니다. 멤버, 권한, 토큰, Git 연결은 복사되지 않습니다.",
        duplicate: "복제",
        projectId: "프로젝트 ID",
        storedVersion: "저장 버전",
        nameSaved: "프로젝트 이름을 저장했습니다.",
        nameRequired: "프로젝트 이름을 입력하세요.",
        nameTooLong: "프로젝트 이름은 200자 이하여야 합니다."
      },
      lifecycle: {
        archiveTitle: "보관",
        archiveDescription:
          "프로젝트 목록에서 숨기고 Studio에서 열 수 없게 합니다. 파일과 기록은 그대로 남고 언제든 복원할 수 있습니다.",
        archive: "프로젝트 보관",
        restoreTitle: "복원",
        restoreDescription:
          "지금은 보관된 상태입니다. 복원하면 프로젝트 목록에 다시 나타나고 Studio에서 열 수 있습니다.",
        restore: "프로젝트 복원",
        deleteTitle: "영구 삭제",
        deleteDescription:
          "파일, 버전, 복구 지점과 권한이 모두 사라지며 되돌릴 수 없습니다. 잠시 쓰지 않을 뿐이라면 보관하세요.",
        delete: "프로젝트 삭제",
        deleteConfirmTitle: "이 프로젝트를 삭제할까요?",
        deleteConfirmDescription: "{name} 프로젝트와 관련 기록을 영구 삭제합니다. 이 작업은 되돌릴 수 없습니다.",
        archived: "프로젝트를 보관했습니다.",
        restored: "프로젝트를 복원했습니다. 다시 Studio에서 열 수 있습니다."
      },
      access: {
        title: "접근 권한",
        description: "이 프로젝트를 누가 열고 편집할 수 있는지 정합니다. 소유자는 항상 관리할 수 있습니다.",
        personalTitle: "나만 볼 수 있는 프로젝트입니다",
        personalDescription:
          "개인 워크스페이스의 프로젝트는 공유할 수 없습니다. 함께 작업하려면 공유 워크스페이스에 프로젝트를 만드세요.",
        hiddenTitle: "권한을 볼 수 없습니다",
        hiddenDescription:
          "프로젝트 권한은 워크스페이스 소유자만 확인하고 바꿀 수 있습니다. 필요한 권한이 있다면 소유자에게 요청하세요.",
        onlyOwnersTitle: "권한을 따로 줄 멤버가 없습니다",
        onlyOwnersDescription:
          "지금은 소유자만 있고, 소유자는 이미 모든 프로젝트를 관리할 수 있습니다. 멤버를 초대하면 이 프로젝트의 권한을 정할 수 있습니다.",
        grantTitle: "멤버에게 권한 주기",
        roleLabel: "권한",
        grant: "권한 주기",
        ambiguousNote:
          "이름이 같은 멤버는 구분할 수 없어 선택할 수 없습니다. 이름을 다르게 바꾼 뒤 다시 시도하거나 팀으로 권한을 주세요.",
        noGrantsTitle: "직접 권한을 받은 멤버가 없습니다",
        noGrantsDescription: "소유자와, 이 프로젝트에 연결된 팀의 팀원은 여기에 없어도 프로젝트를 열 수 있습니다.",
        grantsTitle: "직접 권한을 받은 멤버 {count}명",
        grantsLabel: "직접 권한을 받은 멤버",
        rowRoleLabel: "{name} 권한",
        rowRemoveLabel: "{name} 권한 제거",
        remove: "제거",
        teamsHintBefore: "여러 명에게 같은 권한을 주려면 ",
        teamsLink: "팀",
        teamsHintAfter: "을 만들어 프로젝트를 연결하세요.",
        revoke: "권한 제거",
        revokeDescription: "직접 준 권한이 바로 사라집니다. 팀으로 받은 권한은 그대로 남습니다.",
        revokeTitle: "권한을 제거할까요?",
        revokeNamedTitle: "{name} 님의 권한을 제거할까요?",
        granted: "{name} 님에게 {role} 권한을 주었습니다.",
        changed: "{name} 님의 권한을 바꾸었습니다: {role}",
        revoked: "{name} 님에게 직접 준 권한을 제거했습니다.",
        unknownMember: "확인할 수 없는 멤버",
        memberRequired: "멤버를 선택하세요.",
        roleRequired: "프로젝트 권한을 선택하세요."
      },
      runtime: {
        title: "실행 환경",
        description:
          "코드가 어디에서 어떻게 실행되는지 확인하고, Studio의 터미널과 개발 서버가 받을 환경 변수를 관리합니다.",
        infoTitle: "실행 정보",
        whereLabel: "실행되는 곳",
        whereValue: "Studio를 연 사람의 브라우저",
        whereDetail: "프로젝트마다 분리되어 다른 프로젝트의 파일에 접근하지 않습니다.",
        templateLabel: "템플릿",
        templateDetail: "프로젝트를 만들 때 정해지며 바꿀 수 없습니다.",
        nodeLabel: "Node.js 버전과 실행 명령",
        nodeDetail: "Studio에서 package.json을 고치고 Studio를 다시 시작하면 반영됩니다.",
        dotenvLabel: "프로젝트의 .env 파일",
        dotenvValue: "그대로 사용",
        dotenvDetail:
          "프레임워크가 읽는 .env 파일도 지금처럼 동작합니다. 같은 이름이 양쪽에 있으면 Vite와 Next.js는 여기서 정한 값을 씁니다.",
        environmentFailedTitle: "환경 변수를 불러오지 못했습니다",
        environmentFailedDescription:
          "잠시 뒤 다시 열어 보세요. 계속되면 관리자에게 서버의 암호화 키 설정을 확인해 달라고 요청하세요."
      },
      environment: {
        title: "환경 변수",
        countTitle: "환경 변수 {count}개",
        descriptionEditable:
          "Studio의 터미널과 개발 서버가 이 값을 환경 변수로 받습니다. 바꾼 값은 Studio를 다시 열면 적용됩니다.",
        descriptionReadOnly:
          "이 프로젝트에 정해 둔 환경 변수의 이름입니다. 값은 쓰기 권한이 있는 사람만 보고 바꿀 수 있습니다.",
        emptyTitle: "아직 정해 둔 환경 변수가 없습니다",
        emptyEditable: "아래에서 하나씩 추가하거나 .env 내용을 붙여넣어 한 번에 가져오세요.",
        emptyReadOnly: "쓰기 권한이 있는 멤버가 추가하면 여기에 이름이 보입니다.",
        delete: "삭제",
        deleteDescription: "Studio를 다시 열면 이 변수가 빠집니다. 열려 있는 Studio의 프로세스에는 남아 있습니다.",
        deleteTitle: "{name}을(를) 삭제할까요?",
        variable: "변수",
        kindPlain: "일반 변수",
        kindSecret: "시크릿",
        kindLabel: "변수 종류",
        changeValue: "값 바꾸기",
        rowChangeLabel: "{name} 값 바꾸기",
        rowDeleteLabel: "{name} 삭제",
        secretDescription:
          "시크릿은 암호화해 저장하고, 저장한 뒤에는 누구도 값을 다시 볼 수 없습니다. 복제·공유 링크·다운로드·예제 게시에도 들어가지 않습니다.",
        plainDescription:
          "일반 변수의 값은 쓰기 권한이 있는 멤버에게 보입니다. API 키처럼 감춰야 하는 값은 시크릿으로 저장하세요.",
        addTitle: "변수 추가",
        editTitle: "{name} 값 바꾸기",
        nameLabel: "이름",
        nameDescription: "영문, 숫자, 밑줄(_)만 쓰고 숫자로 시작하지 않습니다. 예: VITE_API_URL",
        valueLabel: "값",
        secretHidden: "지금 값은 볼 수 없습니다. 새 값을 넣으면 바뀝니다.",
        multilineNote: "여러 줄 값도 그대로 저장됩니다.",
        add: "추가",
        saveValue: "값 저장",
        importTitle: ".env에서 가져오기",
        importDescription:
          "KEY=value 줄을 붙여넣으면 한 번에 가져옵니다. # 주석과 따옴표, export 접두어를 이해합니다. 붙여넣은 내용은 파일로 저장되지 않습니다.",
        importFound: "{count}개 항목을 찾았습니다.",
        importLabel: ".env 내용",
        importPlaceholder: "API_URL=https://api.example.com\n# 주석은 건너뜁니다\nFEATURE_FLAG=on",
        importAsSecret: "시크릿으로 저장",
        importAsSecretDescription: "켜면 가져오는 값을 모두 시크릿으로 저장합니다.",
        overwrite: "같은 이름은 덮어쓰기",
        overwriteDescription: "끄면 이미 있는 이름은 그대로 두고 새 이름만 추가합니다.",
        importing: "가져오는 중…",
        import: "가져오기",
        secretPreview: "{mask} 저장한 값은 다시 볼 수 없습니다",
        emptyValue: "(빈 값)",
        added: "{name}을(를) 추가했습니다. Studio를 다시 열면 적용됩니다.",
        replaced: "{name}의 값을 바꿨습니다. Studio를 다시 열면 적용됩니다.",
        deleted: "{name}을(를) 삭제했습니다.",
        imported: "{count}개 항목을 가져왔습니다.",
        importKeptExisting: " 이미 있던 이름은 그대로 두었습니다.",
        errors: {
          DUPLICATE: "같은 이름이 두 번 들어 있습니다.",
          INVALID: "이름은 영문, 숫자, 밑줄(_)만 쓸 수 있고 숫자로 시작할 수 없습니다.",
          LIMIT_EXCEEDED: "프로젝트에 둘 수 있는 변수 개수(100개)나 전체 크기(128KiB)를 넘습니다.",
          REQUIRED: "시크릿에는 값이 있어야 합니다.",
          RESERVED: "Studio가 직접 정하는 이름(PATH, HOME, PORT, NODE_OPTIONS 등)은 쓸 수 없습니다.",
          TOO_LARGE: "값은 32KiB까지 저장할 수 있습니다.",
          nulValue: "값에 NUL 문자를 넣을 수 없습니다.",
          invalid: "입력값이 올바르지 않습니다.",
          forbidden: "환경 변수는 쓰기 권한이 있는 사람만 바꿀 수 있습니다.",
          notFound: "이미 삭제되었거나 볼 수 없는 변수입니다. 새로 고친 뒤 확인하세요.",
          archived: "보관된 프로젝트의 환경 변수는 바꿀 수 없습니다.",
          tooLarge: "한 번에 보내기에는 너무 큽니다. 나눠서 가져오세요.",
          generic: "요청을 완료하지 못했습니다. 잠시 뒤 다시 시도하세요."
        }
      },
      create: {
        sourceLabel: "시작 방식",
        sourceTemplate: "템플릿으로 시작",
        sourceTemplateDescription: "준비된 시작 템플릿으로 새 프로젝트를 만듭니다.",
        sourceZip: "zip 파일 가져오기",
        sourceZipDescription: "내 컴퓨터의 프로젝트를 zip 파일로 가져옵니다.",
        uploading: "파일을 올리는 중…",
        openCreated: "만든 프로젝트 열기",
        zipSaveFailed:
          "프로젝트는 만들었지만 zip 파일 내용을 서버에 저장하지 못했습니다. 프로젝트를 열어 다시 올리거나, 잠시 후 다른 주소로 다시 만드세요.",
        zipRequired: "가져올 zip 파일을 선택하세요.",
        zipTooLarge: "zip 파일이 너무 큽니다. {limit} 이하의 파일만 올릴 수 있습니다.",
        zipUnreadable: "zip 파일을 읽지 못했습니다. 파일이 손상되지 않았는지 확인하세요."
      }
    }
  },
  {
    common: {
      dateLocale: "en-US",
      checkInput: "Check what you entered.",
      saving: "Saving…",
      saveName: "Save name",
      creating: "Creating…",
      deleting: "Deleting…",
      me: "You",
      noSearchResults: "No results",
      tryAgainLater: "Try again in a moment.",
      loadingContent: "Loading content",
      inviteMember: "Invite member",
      selectMember: "Select a member",
      workspaceMember: "Workspace member",
      searchByName: "Search by name",
      searchByNameOrAddress: "Search by name or address"
    },
    roles: {
      member: "Member",
      owner: "Owner",
      help: "Members work in the projects they're allowed into. Owners manage every project, member and team.",
      selectRole: "Select a role."
    },
    members: {
      title: "Members",
      descriptionOwner: "Manage the people you work with and their roles.",
      descriptionMember: "See the people you work with. Owners can invite people and change roles.",
      tabInvitations: "Invitations",
      tabsLabel: "Member management",
      loadFailed: "Couldn't load members",
      filterLabel: "Search and filter members",
      searchLabel: "Search members",
      roleFilter: "Filter by role",
      allRoles: "All roles",
      visibleCount: "{visible} of {total} members",
      noMatchTitle: "No members match",
      noMatchDescription: "Clear the search or pick another role.",
      csvNote: "Save names, roles and account IDs to a file. Email addresses aren't included.",
      exportCsv: "Export CSV",
      countTitle: "{count} members",
      listLabel: "Workspace members"
    },
    memberDetail: {
      metadataTitle: "Member details",
      loadFailed: "Couldn't load member details",
      selfRoleNotice: "You can't change your own role. Ask another owner.",
      ownerOnlyNotice: "Only owners can change roles or remove members.",
      selfTitle: "{name} (you)",
      roleTitle: "Role: {role}",
      accountId: "Account ID",
      roleSection: "Role",
      saveRole: "Save role",
      workspaceRole: "Workspace role",
      roleSaved: "Role saved.",
      removeTitle: "Remove from workspace",
      removeDescription:
        "They will no longer be able to open this workspace or its shared projects. To rejoin, they need a new invitation.",
      removing: "Removing…",
      removeMember: "Remove member",
      removeConfirmTitle: "Remove {name}?",
      removeConfirmDescription:
        "Their access to the workspace and its shared projects ends right away. To rejoin, they need a new invitation."
    },
    invitationLink: {
      title: "Invitation link created",
      description:
        "It hasn't been sent yet. You can't see this link again after you leave this page, so copy it now and send it to the person you're inviting.",
      copy: "Copy link",
      copied: "Copied. Send it to the person you're inviting.",
      copyFailed: "Couldn't copy. Select the link and copy it yourself."
    },
    invitations: {
      metadataTitle: "Invitations",
      loadFailed: "Couldn't load invitations",
      status: {
        accepted: "Accepted",
        declined: "Declined",
        expired: "Expired",
        pending: "Pending",
        revoked: "Revoked",
        superseded: "Replaced by a new invitation"
      },
      filterLabel: "Invitations to show",
      filterPending: "Pending {count}",
      filterAll: "All {count}",
      inviteAction: "Invite a member",
      emptyTitle: "No pending invitations",
      emptyDescription:
        "Invite someone with a NURITEO account by email, and the invitation shows here until they accept.",
      reissueNote: "Reissuing an invitation stops the old link from working.",
      countTitle: "{count} invitations",
      listLabel: "Workspace invitations",
      unknownAccount: "Account {id}",
      reissue: "Reissue",
      revoke: "Revoke",
      rowMeta: "Invited {created} · Expires {expires}",
      rowName: "{name} · Invited as {role}",
      reissuedByEmail: "A new invitation email is queued. The old link no longer works.",
      revoked: "Invitation revoked. The link you sent no longer works."
    },
    invite: {
      title: "Invite member",
      description: "Invite people to work with you in {workspace}, one at a time.",
      loadFailed: "Couldn't load the invitation page",
      loadFailedDescription: "Couldn't check the workspace or your permission to invite.",
      emailLabel: "Email to invite",
      emailDescription:
        "Enter the email the person uses to sign in to NURITEO. People without an account can't be invited.",
      emailRequired: "Enter an email to invite.",
      roleLabel: "Role",
      inviting: "Inviting…",
      submit: "Send invitation",
      emailQueued: "The invitation email is queued. Check Invitations to see whether it was accepted."
    },
    workspaceSettings: {
      title: "Workspace settings",
      workspaceId: "Workspace ID (used in API requests)",
      personalTitle: "{name}'s personal workspace",
      personalDescription: "This space came with your account. Only you can open it, and you can't invite others.",
      personalHint: "To work with other people, create a shared workspace.",
      createShared: "Create shared workspace",
      slugDescription: "Workspace address {slug}",
      ownerCanRename: "Owners can change the workspace name.",
      archived: "Archived workspace",
      viewMembers: "View members",
      accessTitle: "Who has access",
      accessDescription: "Only invited members can open this workspace.",
      accessNote: "Which projects each member can see is set by each project's access settings or by teams.",
      nameTitle: "Workspace name",
      nameDescription: "Every member sees this name. The workspace address ({slug}) can't be changed.",
      nameSaved: "Workspace name saved.",
      nameRequired: "Enter a workspace name.",
      nameTooLong: "The workspace name must be 200 characters or fewer."
    },
    teams: {
      title: "Teams",
      loadFailed: "Couldn't load teams",
      errors: {
        forbidden: "You don't have permission to do this to the team.",
        stale: "The team has changed, or the result couldn't be confirmed. Reload and try again.",
        conflict: "That value is already in use, or the team has changed.",
        invalid: "Something you entered isn't valid. Check it and try again.",
        generic: "Couldn't complete the team request. Check the service status and try again."
      },
      roles: {
        member: "Team member",
        maintainer: "Team maintainer"
      },
      directory: {
        newTeam: "New team",
        description: "Use teams to give several members project access at once.",
        searchLabel: "Search teams",
        visibleCount: "{visible} of {total} teams",
        emptyCreateTitle: "Create your first team",
        emptyCreateDescription:
          "Gather members into a team and connect projects, and every team member gets the same access.",
        emptyViewTitle: "No teams to show",
        emptyViewDescription: "Owners can create teams. Teams you belong to will show here.",
        noResultsDescription: "Try another name or address.",
        countTitle: "{count} teams",
        listLabel: "Workspace teams"
      },
      layout: {
        tabMembers: "Members",
        tabProjects: "Project access",
        tabSettings: "Team settings",
        tabsLabel: "Team management"
      },
      create: {
        title: "New team",
        description: "Create a team, then add members and connect projects.",
        loadFailed: "Couldn't load the new team page",
        loadFailedDescription: "Couldn't check your permission to create teams.",
        nameLabel: "Team name",
        namePlaceholder: "Frontend",
        slugLabel: "Team address",
        submit: "Create team",
        slugRequired: "Enter a team address.",
        slugTooLong: "The team address must be 63 characters or fewer.",
        nameRequired: "Enter a team name.",
        nameTooLong: "The team name must be 200 characters or fewer."
      },
      members: {
        metadataTitle: "Team members",
        loadFailed: "Couldn't load team members",
        unknownMember: "Unknown member",
        allInTeam: "Every workspace member is already on this team.",
        inviteHint: " To add more, invite them to the workspace first.",
        title: "Members",
        description:
          "Team members share the projects connected to the team. Team maintainers also manage the team's name and members.",
        addMember: "Add member",
        teamRole: "Team role",
        searchLabel: "Search team members",
        countTitle: "{count} team members",
        listLabel: "Team members",
        removeFromTeam: "Remove from team",
        removeDescription:
          "Project access they got through this team ends right away. They stay in the workspace and can be added again later.",
        removeTitle: "Remove from the team?",
        removeNamedTitle: "Remove {name} from the team?",
        noResultsDescription: "Try another name.",
        emptyTitle: "No team members yet",
        emptyManage: "Pick a member above to add them. They get the team's project access right away.",
        emptyView: "Team maintainers and owners can add members.",
        rowRoleLabel: "{name}'s team role",
        rowRemoveLabel: "Remove {name} from the team",
        remove: "Remove",
        added: "Team member added.",
        roleSaved: "Team member role saved.",
        removed: "Member removed from the team.",
        selectTeamRole: "Select a team role.",
        selectWorkspaceMember: "Select a workspace member."
      },
      projects: {
        metadataTitle: "Team project access",
        loadFailed: "Couldn't load project access",
        unknownProject: "Archived or hidden project",
        newProject: "New project",
        title: "Project access",
        description: "Every team member gets the role set on each connected project. {help}",
        connect: "Connect project",
        projectLabel: "Project",
        selectProject: "Select a project",
        projectRole: "Project role",
        searchLabel: "Search connected projects",
        emptyTitle: "No connected projects",
        allConnected: "Every active project in the workspace is connected.",
        countTitle: "{count} connected projects",
        listLabel: "Team project roles",
        rowRoleLabel: "Role on {name}",
        rowDisconnectLabel: "Disconnect {name}",
        disconnect: "Disconnect",
        disconnectDescription:
          "Project access team members got through this team ends right away. The project stays, and you can connect it again later.",
        disconnectTitle: "Disconnect this project?",
        disconnectNamedTitle: "Disconnect {name}?",
        emptyNoManage: "Projects an owner connects will show here.",
        emptyNoProjects: "The workspace has no projects yet. Create a project, then connect it to this team.",
        emptyPick: "Pick a project and a role above to connect it.",
        connected: "Project connected. Team members can use it right away.",
        roleSaved: "Project role saved.",
        disconnected: "Project disconnected.",
        selectProjectRole: "Select a project role.",
        projectRequired: "Select a project."
      },
      settings: {
        title: "Team settings",
        loadFailed: "Couldn't load team settings",
        nameTitle: "Team name",
        nameDescription: "The team address ({slug}) can't be changed.",
        nameLabel: "Name",
        nameSaved: "Team name saved.",
        deleteTitle: "Delete team",
        deleteDescription:
          "The team's members and the project access they got through it are removed for good. Projects and workspace members stay.",
        deleteConfirmTitle: "Delete the {name} team?",
        deleteConfirmDescription:
          "The team's members and the project access they got through it are removed right away. This can't be undone."
      }
    },
    project: {
      unavailableTitle: "Project unavailable · NURITEO",
      openStudio: "Open Studio",
      back: "Projects",
      archivedDescription: "{slug} · Archived",
      tabsLabel: "Project management",
      tabs: {
        general: "General",
        history: "Versions and recovery",
        access: "Access",
        share: "Sharing",
        tokens: "Tokens",
        runtime: "Runtime",
        danger: "Archive and delete"
      },
      settingsTitle: "Project settings",
      history: {
        title: "Versions and recovery",
        description: "Go back to a version you named or to a recovery point saved automatically."
      },
      git: {
        title: "Git connection",
        description: "Exchange project files with an external Git repository."
      },
      share: {
        title: "Share links",
        description:
          "Show this project read-only to anyone with the link. Links are managed separately from member access.",
        adminRequiredTitle: "Admin access required",
        adminRequiredDescription:
          "Only people with admin access to the project can create and revoke share links. Ask a project admin."
      },
      tokens: {
        title: "Project tokens",
        description: "Tokens that CI or scripts use to reach this project only."
      },
      general: {
        title: "General",
        nameTitle: "Project name",
        nameDescription: "Shown in the project list and in Studio. The project address ({slug}) can't be changed.",
        infoTitle: "Project details",
        template: "Template",
        workspace: "Workspace",
        createdAt: "Created",
        updatedAt: "Last changed",
        origin: "Source",
        duplicateTitle: "Duplicate project",
        duplicateDescription:
          "Create a new project from the last saved files and the template. Members, roles, tokens and the Git connection aren't copied.",
        duplicate: "Duplicate",
        projectId: "Project ID",
        storedVersion: "Stored version",
        nameSaved: "Project name saved.",
        nameRequired: "Enter a project name.",
        nameTooLong: "The project name must be 200 characters or fewer."
      },
      lifecycle: {
        archiveTitle: "Archive",
        archiveDescription:
          "Hide the project from the project list and stop it opening in Studio. Files and history stay, and you can restore it any time.",
        archive: "Archive project",
        restoreTitle: "Restore",
        restoreDescription:
          "This project is archived. Restoring it brings it back to the project list and lets it open in Studio.",
        restore: "Restore project",
        deleteTitle: "Delete permanently",
        deleteDescription:
          "Files, versions, recovery points and access are all removed, and this can't be undone. If you just aren't using it for now, archive it instead.",
        delete: "Delete project",
        deleteConfirmTitle: "Delete this project?",
        deleteConfirmDescription: "{name} and its history will be deleted permanently. This can't be undone.",
        archived: "Project archived.",
        restored: "Project restored. You can open it in Studio again."
      },
      access: {
        title: "Access",
        description: "Choose who can open and edit this project. Owners can always manage it.",
        personalTitle: "Only you can see this project",
        personalDescription:
          "Projects in a personal workspace can't be shared. To work with others, create the project in a shared workspace.",
        hiddenTitle: "You can't see access settings",
        hiddenDescription: "Only workspace owners can see and change project access. If you need access, ask an owner.",
        onlyOwnersTitle: "No members to give access to",
        onlyOwnersDescription:
          "There are only owners right now, and owners can already manage every project. Invite members to set their access to this project.",
        grantTitle: "Give a member access",
        roleLabel: "Role",
        grant: "Give access",
        ambiguousNote:
          "Members with the same name can't be told apart, so they can't be selected. Rename one and try again, or give access through a team.",
        noGrantsTitle: "No members have direct access",
        noGrantsDescription:
          "Owners and members of teams connected to this project can open it without being listed here.",
        grantsTitle: "{count} members with direct access",
        grantsLabel: "Members with direct access",
        rowRoleLabel: "{name}'s role",
        rowRemoveLabel: "Remove {name}'s access",
        remove: "Remove",
        teamsHintBefore: "To give several people the same access, create a ",
        teamsLink: "team",
        teamsHintAfter: " and connect the project to it.",
        revoke: "Remove access",
        revokeDescription: "The access you gave directly ends right away. Access from teams stays.",
        revokeTitle: "Remove access?",
        revokeNamedTitle: "Remove {name}'s access?",
        granted: "Gave {name} {role} access.",
        changed: "Changed {name}'s access: {role}",
        revoked: "Removed the access you gave {name} directly.",
        unknownMember: "Unknown member",
        memberRequired: "Select a member.",
        roleRequired: "Select a project role."
      },
      runtime: {
        title: "Runtime",
        description:
          "See where and how your code runs, and manage the environment variables Studio's terminal and dev server receive.",
        infoTitle: "Runtime details",
        whereLabel: "Where it runs",
        whereValue: "The browser of whoever opens Studio",
        whereDetail: "Each project is isolated and can't reach another project's files.",
        templateLabel: "Template",
        templateDetail: "Set when the project is created and can't be changed.",
        nodeLabel: "Node.js version and start command",
        nodeDetail: "Edit package.json in Studio and restart Studio to apply it.",
        dotenvLabel: "The project's .env files",
        dotenvValue: "Used as they are",
        dotenvDetail:
          ".env files your framework reads still work. When a name is set in both places, Vite and Next.js use the value set here.",
        environmentFailedTitle: "Couldn't load environment variables",
        environmentFailedDescription:
          "Try again in a moment. If it keeps happening, ask an administrator to check the server's encryption key setting."
      },
      environment: {
        title: "Environment variables",
        countTitle: "{count} environment variables",
        descriptionEditable:
          "Studio's terminal and dev server receive these as environment variables. Changes apply the next time Studio opens.",
        descriptionReadOnly:
          "The names of the environment variables set for this project. Only people with write access can see and change values.",
        emptyTitle: "No environment variables yet",
        emptyEditable: "Add them one at a time below, or paste a .env file to import them all at once.",
        emptyReadOnly: "Names will show here once a member with write access adds variables.",
        delete: "Delete",
        deleteDescription:
          "The variable is gone the next time Studio opens. Processes in a Studio that's already open keep it.",
        deleteTitle: "Delete {name}?",
        variable: "this variable",
        kindPlain: "Plain variable",
        kindSecret: "Secret",
        kindLabel: "Variable type",
        changeValue: "Change value",
        rowChangeLabel: "Change the value of {name}",
        rowDeleteLabel: "Delete {name}",
        secretDescription:
          "Secrets are stored encrypted, and nobody can see the value again once it's saved. They're left out of duplicates, share links, downloads and published examples.",
        plainDescription:
          "Members with write access can see plain values. Save values that must stay hidden, such as API keys, as secrets.",
        addTitle: "Add variable",
        editTitle: "Change the value of {name}",
        nameLabel: "Name",
        nameDescription: "Use letters, digits and underscores (_), not starting with a digit. Example: VITE_API_URL",
        valueLabel: "Value",
        secretHidden: "You can't see the current value. Enter a new value to replace it.",
        multilineNote: "Values with several lines are saved as they are.",
        add: "Add",
        saveValue: "Save value",
        importTitle: "Import from .env",
        importDescription:
          "Paste KEY=value lines to import them all at once. # comments, quotes and the export prefix are understood. What you paste isn't saved as a file.",
        importFound: "Found {count} entries.",
        importLabel: ".env contents",
        importPlaceholder: "API_URL=https://api.example.com\n# Comments are skipped\nFEATURE_FLAG=on",
        importAsSecret: "Save as secrets",
        importAsSecretDescription: "When on, every imported value is saved as a secret.",
        overwrite: "Overwrite existing names",
        overwriteDescription: "When off, existing names are kept and only new names are added.",
        importing: "Importing…",
        import: "Import",
        secretPreview: "{mask} Saved values can't be shown again",
        emptyValue: "(empty)",
        added: "Added {name}. It applies the next time Studio opens.",
        replaced: "Changed the value of {name}. It applies the next time Studio opens.",
        deleted: "Deleted {name}.",
        imported: "Imported {count} entries.",
        importKeptExisting: " Existing names were kept.",
        errors: {
          DUPLICATE: "The same name appears twice.",
          INVALID: "Names can use only letters, digits and underscores (_), and can't start with a digit.",
          LIMIT_EXCEEDED: "This goes over the project's limit on variables (100) or total size (128 KiB).",
          REQUIRED: "Secrets need a value.",
          RESERVED: "Names Studio sets itself (PATH, HOME, PORT, NODE_OPTIONS and so on) can't be used.",
          TOO_LARGE: "Values can be up to 32 KiB.",
          nulValue: "Values can't contain the NUL character.",
          invalid: "Something you entered isn't valid.",
          forbidden: "Only people with write access can change environment variables.",
          notFound: "The variable was already deleted or you can't see it. Refresh and check.",
          archived: "Environment variables of an archived project can't be changed.",
          tooLarge: "That's too much to send at once. Import it in parts.",
          generic: "Couldn't complete the request. Try again in a moment."
        }
      },
      create: {
        sourceLabel: "How to start",
        sourceTemplate: "Start from a template",
        sourceTemplateDescription: "Create a new project from a ready-made starter template.",
        sourceZip: "Import a zip file",
        sourceZipDescription: "Bring in a project from your computer as a zip file.",
        uploading: "Uploading files…",
        openCreated: "Open the new project",
        zipSaveFailed:
          "The project was created, but the zip contents couldn't be saved on the server. Open the project and upload again, or create it again later under a different address.",
        zipRequired: "Choose a zip file to import.",
        zipTooLarge: "The zip file is too large. Only files up to {limit} can be uploaded.",
        zipUnreadable: "Couldn't read the zip file. Check that the file isn't damaged."
      }
    }
  }
);

export type WorkspacePagesMessages = typeof workspacePages.ko;
