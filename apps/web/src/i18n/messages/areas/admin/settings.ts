import { defineMessages } from "#src/i18n/define-messages.ts";

export const settings = defineMessages(
  {
    categories: {
      security: "보안",
      identity: "로그인과 초대",
      token: "액세스 토큰",
      workspace: "저장 용량",
      project: "프로젝트 크기",
      runtime: "프로젝트 실행",
      object_storage: "파일 저장과 정리",
      notification: "알림",
      audit: "감사 로그",
      smtp: "이메일 발송 (SMTP)",
      unsupported: "업데이트 필요"
    },
    descriptors: {
      "audit.retention_days": {
        label: "감사 로그 보관 기간",
        description: "기간이 지난 기록은 자동으로 삭제됩니다."
      },
      "invitations.default_expiry_hours": {
        label: "초대 유효 기간",
        description: "새 초대 링크를 사용할 수 있는 기간입니다."
      },
      "notifications.general_retention_days": {
        label: "일반 알림 보관 기간",
        description: "앱 안의 일반 알림을 보관하는 기간입니다."
      },
      "notifications.security_retention_days": {
        label: "보안 알림 보관 기간",
        description: "로그인, 비밀번호 같은 보안 알림을 보관하는 기간입니다."
      },
      "object_storage.gc.batch_size": {
        label: "한 번에 정리할 파일 수",
        description: "늘리면 빨리 비워지지만 저장소 부하가 커집니다."
      },
      "object_storage.gc.enabled": {
        label: "쓰지 않는 파일 자동 정리",
        description: "어디에서도 쓰지 않는 파일을 보관 기간이 지난 뒤 삭제합니다."
      },
      "object_storage.gc.grace_period_hours": {
        label: "삭제 전 보관 기간",
        description: "쓰지 않게 된 파일을 삭제하기 전까지 남겨 두는 시간입니다."
      },
      "object_storage.gc.interval_hours": {
        label: "자동 정리 간격",
        description: "쓰지 않는 파일을 찾아 정리하는 주기입니다."
      },
      "object_storage.multipart.browser_concurrency": {
        label: "동시에 올리는 조각 수",
        description: "큰 파일을 나눠 올릴 때 브라우저가 동시에 보내는 개수입니다."
      },
      "object_storage.multipart.incomplete_cleanup_hours": {
        label: "끝나지 않은 업로드 정리",
        description: "이 시간이 지나도 끝나지 않은 업로드를 삭제합니다."
      },
      "object_storage.multipart.part_size_bytes": {
        label: "업로드 조각 크기",
        description: "큰 파일을 나눠 올릴 때 조각 하나의 크기입니다."
      },
      "object_storage.payload_max_bytes": {
        label: "한 번에 저장할 수 있는 최대 크기",
        description: "프로젝트를 한 번 저장할 때 허용하는 전체 크기입니다."
      },
      "object_storage.presign_download_expiry_minutes": {
        label: "다운로드 링크 유효 시간",
        description: "파일을 내려받는 임시 링크를 사용할 수 있는 시간입니다."
      },
      "object_storage.presign_upload_expiry_minutes": {
        label: "업로드 링크 유효 시간",
        description: "파일을 올리는 임시 링크를 사용할 수 있는 시간입니다."
      },
      "object_storage.single_put_max_bytes": {
        label: "나누지 않고 올릴 최대 크기",
        description: "이보다 큰 파일은 여러 조각으로 나눠 올립니다."
      },
      "projects.file_count_max": {
        label: "프로젝트 파일 수 제한",
        description: "프로젝트 하나에 넣을 수 있는 파일 수입니다."
      },
      "projects.path_depth_max": {
        label: "폴더 깊이 제한",
        description: "폴더 안에 폴더를 몇 단계까지 만들 수 있는지 정합니다."
      },
      "projects.path_length_max_bytes": {
        label: "파일 경로 길이 제한",
        description: "폴더 이름을 포함한 전체 경로의 길이입니다."
      },
      "projects.single_file_max_bytes": {
        label: "파일 하나의 최대 크기",
        description: "이보다 큰 파일은 프로젝트에 넣을 수 없습니다."
      },
      "projects.source_max_bytes": {
        label: "프로젝트 전체 크기 제한",
        description: "프로젝트 하나의 모든 파일을 더한 크기입니다."
      },
      "runtime.network.default": {
        label: "새 실행 환경의 네트워크",
        description: "프로젝트를 실행할 때 외부 네트워크에 연결할 수 있는지 정합니다."
      },
      "security.mfa_enforcement": {
        label: "2단계 인증 필수 대상",
        description: "누가 2단계 인증을 등록해야 하는지 정합니다."
      },
      "security.mfa_grace_period_days": {
        label: "2단계 인증 등록 기한",
        description: "필수 대상이 된 뒤 등록할 때까지 기다리는 기간입니다."
      },
      "security.reauthentication_window_minutes": {
        label: "관리자 재인증 유지 시간",
        description: "중요한 변경을 할 때 이 시간 안에 로그인했다면 다시 묻지 않습니다."
      },
      "sessions.absolute_timeout_minutes": {
        label: "로그인 최대 유지 기간",
        description: "계속 사용하더라도 이 기간이 지나면 다시 로그인해야 합니다."
      },
      "sessions.idle_timeout_minutes": {
        label: "사용하지 않을 때 로그인 유지 기간",
        description: "이 기간 동안 사용하지 않으면 자동으로 로그아웃됩니다."
      },
      "smtp.enabled": {
        label: "이메일 발송",
        description: "초대와 알림을 이메일로 보냅니다."
      },
      "smtp.from_address": {
        label: "보내는 주소",
        description: "받는 사람에게 표시되는 이메일 주소입니다."
      },
      "smtp.from_name": {
        label: "보내는 이름",
        description: "받는 사람에게 표시되는 이름입니다."
      },
      "smtp.host": {
        label: "메일 서버 주소",
        description: "이메일을 전달할 SMTP 서버입니다."
      },
      "smtp.port": {
        label: "메일 서버 포트",
        description: "SMTP 서버의 포트 번호입니다."
      },
      "smtp.preflight_timeout_ms": {
        label: "연결 확인 제한 시간",
        description: "메일 서버의 응답을 기다리는 시간입니다."
      },
      "smtp.security": {
        label: "연결 보안",
        description: "메일 서버와 통신을 암호화하는 방식입니다."
      },
      "tokens.default_expiry_days": {
        label: "토큰 기본 유효 기간",
        description: "새 액세스 토큰을 만들 때 먼저 제안하는 기간입니다."
      },
      "tokens.maximum_expiry_days": {
        label: "토큰 최대 유효 기간",
        description: "액세스 토큰에 지정할 수 있는 가장 긴 기간입니다."
      },
      "workspace.organization_default_quota_bytes": {
        label: "조직 기본 용량",
        description: "조직 워크스페이스가 사용할 수 있는 저장 공간입니다."
      },
      "workspace.personal_default_quota_bytes": {
        label: "개인 기본 용량",
        description: "개인 워크스페이스가 사용할 수 있는 저장 공간입니다."
      },
      "workspace.quota_critical_percent": {
        label: "용량 긴급 알림 기준",
        description: "사용량이 이 비율을 넘으면 긴급으로 알립니다."
      },
      "workspace.quota_limit_percent": {
        label: "저장 차단 기준",
        description: "사용량이 이 비율에 이르면 새로 저장할 수 없습니다."
      },
      "workspace.quota_warning_percent": {
        label: "용량 주의 알림 기준",
        description: "사용량이 이 비율을 넘으면 주의로 알립니다."
      }
    },
    undescribed: "이 웹 버전에 아직 설명이 없는 설정입니다.",
    units: {
      percent: "%",
      count: "개",
      levels: "단계",
      bytes: "바이트",
      milliseconds: "밀리초",
      minutes: "분",
      hours: "시간",
      days: "일"
    },
    valueWithUnit: "{value}{unit}",
    choices: {
      administrators: "관리자만",
      all_local_users: "비밀번호로 로그인하는 모든 사용자",
      browser_direct: "외부 연결 허용",
      "implicit-tls": "처음부터 암호화 (TLS)",
      off: "사용 안 함",
      runtime_offline: "외부 연결 차단",
      starttls: "연결 후 암호화 (STARTTLS)"
    },
    unlimited: "제한 없음",
    on: "사용",
    off: "사용 안 함",
    applyScopes: {
      immediate: "저장하면 바로",
      new_operations: "저장한 뒤 새로 하는 작업부터",
      new_resources: "저장한 뒤 새로 만드는 항목부터",
      next_sweep: "다음 자동 정리부터",
      server_restart: "서버를 다시 시작한 뒤"
    },
    applyModes: {
      live: "바로 적용",
      new_runtime: "새로 실행하는 프로젝트부터 적용",
      server_restart: "서버를 다시 시작하면 적용"
    },
    editor: {
      review: "영향 검토",
      apply: "변경 적용",
      restartNote: " 서버를 다시 시작하면 적용됩니다.",
      reload: "최신 상태 불러오기",
      resetDefault: "기본값으로 초기화",
      cancel: "취소",
      limitMode: "{label} 제한 방식",
      custom: "직접 지정",
      impactTitle: "적용하면 이렇게 바뀝니다",
      applyScope: "적용 시점",
      affected: "영향을 받는 항목",
      nonCompliant: "새 기준에 맞지 않는 항목",
      items: "{count}개",
      gracePeriod: "유예 기간",
      noAutoDelete: "적용하는 순간 기존 데이터는 자동으로 삭제되지 않습니다.",
      nextSweepNote: " 다만 다음 자동 정리부터는 새 기준이 적용되어 오래된 항목이 삭제될 수 있습니다.",
      reauthNote: " 이 변경에는 최근 관리자 재인증이 필요합니다.",
      none: "없음",
      defaultValue: "기본값 {value}",
      enteredValue: "입력한 값 {value} · {default}"
    },
    page: {
      title: "인스턴스 설정",
      description:
        "서버 전체에 적용되는 기본값과 제한을 정합니다. 값을 바꾸면 영향을 먼저 보여 주고, 적용한 변경은 감사 로그에 남습니다.",
      restartBadge: "재시작 필요",
      restartTitle: "서버를 다시 시작해야 적용되는 변경이 있습니다",
      restartDescription: "다시 시작하기 전까지는 이전 값으로 작동합니다. 사용자가 적은 시간에 서버를 다시 시작하세요.",
      search: "설정 검색",
      categoriesLabel: "설정 분류",
      noResultsTitle: "검색 결과가 없습니다",
      noResultsBody: "다른 이름으로 검색하거나 검색어를 지우고 분류에서 찾아보세요.",
      changeInPolicy: "{label} 정책 화면에서 변경",
      policyLink: "정책 화면에서 변경",
      webUpdate: "웹 업데이트 필요",
      technical: "기술 정보",
      installedVersion: "설치된 버전",
      schemaVersion: "데이터베이스 버전",
      registryVersion: "설정 형식 버전",
      registryValue: "{version} (설정 {count}개)",
      versionSuffix: "{mode} · 변경 버전 {version}",
      smtpNote: "현재 값을 확인만 할 수 있습니다. 변경은 서버 설정에서 합니다.",
      unsupportedNote:
        "서버가 이 웹 화면보다 새 버전이어서 읽기 전용으로 표시합니다. 웹을 업데이트하면 변경할 수 있습니다."
    },
    hook: {
      reviewFirst: "변경을 적용하기 전에 영향을 먼저 확인하세요.",
      saved: "{label} 설정을 저장했습니다.",
      restartNote: " 서버를 다시 시작하면 적용됩니다.",
      conflict: "다른 곳에서 설정이 변경되었습니다. 최신 값을 불러온 뒤 다시 변경하세요.",
      reauth: "보안을 위해 다시 로그인한 뒤 변경하세요.",
      forbidden: "이 설정을 변경할 권한이 없습니다.",
      invalid: "사용할 수 없는 값입니다. 다른 설정과 충돌하지 않는지 확인하세요.",
      unknown: "저장됐는지 확인하지 못했습니다. 페이지를 새로 고쳐 현재 값을 확인하세요."
    },
    schema: {
      chooseListed: "목록에 있는 값을 선택하세요.",
      integerRange: "{minimum}부터 {maximum} 사이의 정수를 입력하세요.",
      required: "값을 입력하세요."
    }
  },
  {
    categories: {
      security: "Security",
      identity: "Sign-in and invitations",
      token: "Access tokens",
      workspace: "Storage quota",
      project: "Project size",
      runtime: "Project runtime",
      object_storage: "File storage and cleanup",
      notification: "Notifications",
      audit: "Audit log",
      smtp: "Email sending (SMTP)",
      unsupported: "Needs an update"
    },
    descriptors: {
      "audit.retention_days": {
        label: "Audit log retention",
        description: "Records older than this are deleted automatically."
      },
      "invitations.default_expiry_hours": {
        label: "Invitation lifetime",
        description: "How long a new invitation link can be used."
      },
      "notifications.general_retention_days": {
        label: "General notification retention",
        description: "How long general in-app notifications are kept."
      },
      "notifications.security_retention_days": {
        label: "Security notification retention",
        description: "How long security notifications, such as sign-ins and password changes, are kept."
      },
      "object_storage.gc.batch_size": {
        label: "Files cleaned up per batch",
        description: "Higher values clear space faster but put more load on storage."
      },
      "object_storage.gc.enabled": {
        label: "Clean up unused files automatically",
        description: "Deletes files that nothing uses once their retention period has passed."
      },
      "object_storage.gc.grace_period_hours": {
        label: "Retention before deletion",
        description: "How long an unused file is kept before it is deleted."
      },
      "object_storage.gc.interval_hours": {
        label: "Cleanup interval",
        description: "How often unused files are found and cleaned up."
      },
      "object_storage.multipart.browser_concurrency": {
        label: "Parallel upload parts",
        description: "How many parts the browser sends at once when uploading a large file in parts."
      },
      "object_storage.multipart.incomplete_cleanup_hours": {
        label: "Clean up unfinished uploads",
        description: "Uploads still unfinished after this long are deleted."
      },
      "object_storage.multipart.part_size_bytes": {
        label: "Upload part size",
        description: "The size of each part when a large file is uploaded in parts."
      },
      "object_storage.payload_max_bytes": {
        label: "Maximum size per save",
        description: "The total size allowed when a project is saved once."
      },
      "object_storage.presign_download_expiry_minutes": {
        label: "Download link lifetime",
        description: "How long a temporary download link can be used."
      },
      "object_storage.presign_upload_expiry_minutes": {
        label: "Upload link lifetime",
        description: "How long a temporary upload link can be used."
      },
      "object_storage.single_put_max_bytes": {
        label: "Maximum single-part upload",
        description: "Files larger than this are uploaded in several parts."
      },
      "projects.file_count_max": {
        label: "Project file limit",
        description: "How many files one project can hold."
      },
      "projects.path_depth_max": {
        label: "Folder depth limit",
        description: "How many levels of folders can be nested."
      },
      "projects.path_length_max_bytes": {
        label: "File path length limit",
        description: "The length of the full path, including folder names."
      },
      "projects.single_file_max_bytes": {
        label: "Maximum file size",
        description: "Files larger than this cannot be added to a project."
      },
      "projects.source_max_bytes": {
        label: "Project size limit",
        description: "The combined size of all files in one project."
      },
      "runtime.network.default": {
        label: "Network for new runtimes",
        description: "Whether a running project can reach external networks."
      },
      "security.mfa_enforcement": {
        label: "Who must use two-step verification",
        description: "Who has to set up two-step verification."
      },
      "security.mfa_grace_period_days": {
        label: "Two-step verification deadline",
        description: "How long someone has to set it up after it becomes required for them."
      },
      "security.reauthentication_window_minutes": {
        label: "Administrator re-authentication window",
        description: "Important changes skip the sign-in prompt if you signed in within this time."
      },
      "sessions.absolute_timeout_minutes": {
        label: "Maximum sign-in duration",
        description: "Even with continued use, you must sign in again after this long."
      },
      "sessions.idle_timeout_minutes": {
        label: "Idle sign-in duration",
        description: "You are signed out automatically after this long without use."
      },
      "smtp.enabled": {
        label: "Email sending",
        description: "Sends invitations and notifications by email."
      },
      "smtp.from_address": {
        label: "From address",
        description: "The email address recipients see."
      },
      "smtp.from_name": {
        label: "From name",
        description: "The name recipients see."
      },
      "smtp.host": {
        label: "Mail server address",
        description: "The SMTP server that delivers email."
      },
      "smtp.port": {
        label: "Mail server port",
        description: "The SMTP server's port number."
      },
      "smtp.preflight_timeout_ms": {
        label: "Connection check timeout",
        description: "How long to wait for the mail server to respond."
      },
      "smtp.security": {
        label: "Connection security",
        description: "How traffic to the mail server is encrypted."
      },
      "tokens.default_expiry_days": {
        label: "Default token lifetime",
        description: "The lifetime suggested first when creating an access token."
      },
      "tokens.maximum_expiry_days": {
        label: "Maximum token lifetime",
        description: "The longest lifetime an access token can have."
      },
      "workspace.organization_default_quota_bytes": {
        label: "Default organization quota",
        description: "Storage an organization workspace can use."
      },
      "workspace.personal_default_quota_bytes": {
        label: "Default personal quota",
        description: "Storage a personal workspace can use."
      },
      "workspace.quota_critical_percent": {
        label: "Critical usage alert",
        description: "Sends a critical alert when usage passes this percentage."
      },
      "workspace.quota_limit_percent": {
        label: "Save block threshold",
        description: "Nothing new can be saved once usage reaches this percentage."
      },
      "workspace.quota_warning_percent": {
        label: "Usage warning alert",
        description: "Sends a warning when usage passes this percentage."
      }
    },
    undescribed: "This web version has no description for this setting yet.",
    units: {
      percent: "%",
      count: "items",
      levels: "levels",
      bytes: "bytes",
      milliseconds: "ms",
      minutes: "min",
      hours: "hours",
      days: "days"
    },
    valueWithUnit: "{value} {unit}",
    choices: {
      administrators: "Administrators only",
      all_local_users: "Everyone who signs in with a password",
      browser_direct: "Allow external connections",
      "implicit-tls": "Encrypted from the start (TLS)",
      off: "Off",
      runtime_offline: "Block external connections",
      starttls: "Encrypted after connecting (STARTTLS)"
    },
    unlimited: "No limit",
    on: "On",
    off: "Off",
    applyScopes: {
      immediate: "As soon as it is saved",
      new_operations: "From the next operation after saving",
      new_resources: "From items created after saving",
      next_sweep: "From the next automatic cleanup",
      server_restart: "After the server restarts"
    },
    applyModes: {
      live: "Applies immediately",
      new_runtime: "Applies to newly started projects",
      server_restart: "Applies after a server restart"
    },
    editor: {
      review: "Review impact",
      apply: "Apply change",
      restartNote: " Applies after the server restarts.",
      reload: "Load latest",
      resetDefault: "Reset to default",
      cancel: "Cancel",
      limitMode: "{label} limit",
      custom: "Set a value",
      impactTitle: "Applying this changes the following",
      applyScope: "Takes effect",
      affected: "Affected items",
      nonCompliant: "Items outside the new limit",
      items: "{count} items",
      gracePeriod: "Grace period",
      noAutoDelete: "Existing data is not deleted automatically when this is applied.",
      nextSweepNote: " From the next automatic cleanup, though, the new limit applies and older items may be deleted.",
      reauthNote: " This change needs a recent administrator re-authentication.",
      none: "None",
      defaultValue: "Default {value}",
      enteredValue: "Entered {value} · {default}"
    },
    page: {
      title: "Instance settings",
      description:
        "Sets the defaults and limits for the whole server. Changes show their impact first, and applied changes are recorded in the audit log.",
      restartBadge: "Restart needed",
      restartTitle: "Some changes apply only after the server restarts",
      restartDescription: "Until then the previous values stay in effect. Restart the server at a quiet time.",
      search: "Search settings",
      categoriesLabel: "Setting categories",
      noResultsTitle: "No results",
      noResultsBody: "Try another name, or clear the search and browse the categories.",
      changeInPolicy: "Change {label} on the policy page",
      policyLink: "Change on the policy page",
      webUpdate: "Web update needed",
      technical: "Technical details",
      installedVersion: "Installed version",
      schemaVersion: "Database version",
      registryVersion: "Settings format version",
      registryValue: "{version} ({count} settings)",
      versionSuffix: "{mode} · revision {version}",
      smtpNote: "Values here are read-only. Change them in the server configuration.",
      unsupportedNote:
        "The server is newer than this web app, so these are shown read-only. Update the web app to change them."
    },
    hook: {
      reviewFirst: "Review the impact before applying the change.",
      saved: "Saved {label}.",
      restartNote: " Applies after the server restarts.",
      conflict: "The setting was changed elsewhere. Load the latest value, then change it again.",
      reauth: "For security, sign in again before making this change.",
      forbidden: "You do not have permission to change this setting.",
      invalid: "That value can't be used. Check that it does not conflict with other settings.",
      unknown: "Could not confirm the save. Refresh the page to check the current value."
    },
    schema: {
      chooseListed: "Choose a value from the list.",
      integerRange: "Enter a whole number from {minimum} to {maximum}.",
      required: "Enter a value."
    }
  }
);
