import { defineMessages } from "#src/i18n/define-messages.ts";

export const operations = defineMessages(
  {
    title: "운영 현황",
    description: "서비스에 문제가 있는지, 지금 할 일이 있는지 확인합니다.",
    states: {
      nominal: "정상",
      degraded: "주의",
      unavailable: "확인 불가"
    },
    nominalTitle: "서비스가 정상으로 작동하고 있습니다",
    attentionTitle: "확인이 필요한 문제가 있습니다",
    nominalDescription: "데이터베이스, 파일 저장과 정리에 문제가 없습니다.",
    attentionDescription: "아래 항목부터 확인하세요.",
    asOf: "{time} 한국 시간 기준",
    issuesTitle: "확인이 필요한 항목",
    issuesDescription:
      "상세 엔드포인트, 자격 증명과 내부 오류 내용은 표시하지 않습니다. 자세한 원인은 서버 로그에서 확인하세요.",
    checksTitle: "점검 항목",
    checksFooter: "백업과 이메일 전송 상태는 이 결과에 포함되지 않습니다.",
    checkBackups: "백업 확인",
    checkEmail: "이메일 확인",
    dependenciesTitle: "데이터베이스와 오브젝트 스토리지",
    dependenciesDescription: "프로젝트와 계정을 저장하는 데 꼭 필요한 연결입니다.",
    cleanupTitle: "불필요한 파일 정리",
    viewCleanup: "정리 대상 보기",
    usageTitle: "사용량",
    usage: {
      unavailable: "사용량을 집계하지 못했습니다. 잠시 뒤 새로 고치세요.",
      users: "사용자",
      organizations: "조직",
      projects: "프로젝트",
      bundles: "저장된 프로젝트 버전",
      storage: "사용 중인 저장 공간",
      reserved: "업로드용으로 확보한 공간",
      peopleCount: "{count}명",
      itemCount: "{count}개",
      note: "NURITEO가 기록한 크기입니다. 스토리지 업체의 청구 용량과 다를 수 있습니다."
    },
    issues: {
      cleanupUnavailableTitle: "파일 정리 상태를 확인할 수 없습니다",
      cleanupBackloggedTitle: "불필요한 파일 정리가 밀려 있습니다",
      cleanupUnavailableDescription: "데이터베이스 연결을 확인한 뒤 새로 고치세요.",
      cleanupBackloggedDescription: "{summary} 오브젝트 스토리지 연결과 서버 로그를 확인하세요.",
      usageTitle: "사용량을 집계하지 못했습니다",
      usageDescription: "서비스 이용에는 영향이 없습니다. 잠시 뒤 새로 고치세요."
    },
    cleanup: {
      unavailable: "작업 상태를 불러오지 못했습니다.",
      failed: "실패",
      retrying: "재시도 대기",
      running: "실행 중",
      queued: "대기",
      count: "{label} {count}개",
      empty: "밀린 작업이 없습니다.",
      oldest: " 가장 오래된 작업은 {age}째 기다리고 있습니다."
    },
    dependencies: {
      unknown: {
        title: "필수 서비스 상태를 확인할 수 없습니다",
        description: "잠시 뒤 새로 고치고, 계속되면 서버 로그를 확인하세요."
      },
      configuration: {
        title: "필수 서비스 점검이 설정되지 않았습니다",
        description: "서버 실행 설정을 확인한 뒤 다시 시작하세요."
      },
      capacity: {
        title: "점검 요청이 몰려 상태를 확인하지 못했습니다",
        description: "잠시 뒤 새로 고치세요."
      },
      deadline: {
        title: "필수 서비스가 제때 응답하지 않았습니다",
        description: "데이터베이스와 오브젝트 스토리지의 부하와 네트워크를 확인하세요."
      },
      database_timeout: {
        title: "데이터베이스가 제때 응답하지 않았습니다",
        description: "데이터베이스 부하와 네트워크를 확인하세요."
      },
      database: {
        title: "데이터베이스에 연결할 수 없습니다",
        description: "데이터베이스가 실행 중인지, 접속 설정이 맞는지 확인하세요."
      },
      schema_pending: {
        title: "데이터베이스 업데이트가 남아 있습니다",
        description: "현재 버전의 데이터베이스 마이그레이션을 실행하세요."
      },
      schema_dirty: {
        title: "데이터베이스 업데이트가 중간에 멈췄습니다",
        description: "중단된 마이그레이션을 해결한 뒤 서버를 다시 시작하세요."
      },
      schema_checksum_mismatch: {
        title: "데이터베이스 업데이트 기록이 현재 버전과 다릅니다",
        description: "공식 릴리스가 맞는지 확인하고, 필요하면 백업에서 복구하세요."
      },
      schema_unsupported: {
        title: "데이터베이스가 설치된 서버보다 새 버전입니다",
        description: "데이터베이스와 맞는 서버 버전을 설치하세요."
      },
      object_storage_timeout: {
        title: "오브젝트 스토리지가 제때 응답하지 않았습니다",
        description: "스토리지 서버의 부하와 네트워크를 확인하세요."
      },
      object_storage: {
        title: "오브젝트 스토리지에 연결할 수 없습니다",
        description: "스토리지 서버가 실행 중인지, 주소와 접속 키가 맞는지 확인하세요."
      }
    },
    supportBundle: {
      title: "진단 파일",
      description:
        "도움을 요청할 때 첨부할 수 있는 JSON 파일입니다. 이 기기에만 저장되며 어떤 정보도 자동으로 업로드되지 않습니다.",
      preparing: "준비 중…",
      download: "진단 파일 다운로드",
      failed: "진단 파일을 만들지 못했습니다. 잠시 뒤 다시 시도하세요.",
      showContents: "파일에 들어가는 정보 보기",
      includes: "들어가는 정보",
      excludes: "절대 들어가지 않는 정보",
      maximum: "파일 크기는 최대 {size}입니다.",
      items: {
        "release and non-sensitive runtime identity": "설치된 버전과 실행 환경 이름",
        "database schema and configuration fingerprint": "데이터베이스 버전과 설정 식별값",
        "dependency, cleanup, and aggregate usage state": "필수 서비스, 정리 작업, 전체 사용량 상태",
        "integration kind and active/disabled counts": "연동 종류와 사용 중인 개수",
        "bounded diagnostic codes and operation ID": "진단 코드와 작업 번호",
        "Project source, Bundles, and object payloads": "프로젝트 소스와 저장된 파일",
        "terminal output and runtime console text": "터미널과 콘솔 출력",
        "environment values, cookies, tokens, and authorization headers": "환경 변수, 쿠키, 토큰, 인증 헤더",
        "OIDC claims, private keys, CA PEM, and integration authentication material":
          "로그인 정보, 비밀 키, 인증서, 연동 자격 증명",
        "request bodies, response bodies, and database application records": "요청과 응답 내용, 데이터베이스 기록"
      }
    }
  },
  {
    title: "Operations",
    description: "Check whether the service has problems and whether anything needs doing now.",
    states: {
      nominal: "Healthy",
      degraded: "Degraded",
      unavailable: "Unavailable"
    },
    nominalTitle: "The service is running normally",
    attentionTitle: "Some problems need attention",
    nominalDescription: "Database, file storage and cleanup are fine.",
    attentionDescription: "Start with the items below.",
    asOf: "As of {time} KST",
    issuesTitle: "Needs attention",
    issuesDescription:
      "Endpoints, credentials and internal error details are not shown. Check the server logs for the cause.",
    checksTitle: "Checks",
    checksFooter: "Backup and email delivery status are not part of this result.",
    checkBackups: "Check backups",
    checkEmail: "Check email",
    dependenciesTitle: "Database and object storage",
    dependenciesDescription: "Connections required to store projects and accounts.",
    cleanupTitle: "Unused file cleanup",
    viewCleanup: "View cleanup items",
    usageTitle: "Usage",
    usage: {
      unavailable: "Could not total usage. Refresh in a moment.",
      users: "Users",
      organizations: "Organizations",
      projects: "Projects",
      bundles: "Saved project versions",
      storage: "Storage in use",
      reserved: "Reserved for uploads",
      peopleCount: "{count}",
      itemCount: "{count}",
      note: "These are sizes NURITEO recorded. They may differ from what your storage provider bills."
    },
    issues: {
      cleanupUnavailableTitle: "Cleanup status is unavailable",
      cleanupBackloggedTitle: "Unused file cleanup is backlogged",
      cleanupUnavailableDescription: "Check the database connection, then refresh.",
      cleanupBackloggedDescription: "{summary} Check the object storage connection and server logs.",
      usageTitle: "Could not total usage",
      usageDescription: "The service is not affected. Refresh in a moment."
    },
    cleanup: {
      unavailable: "Could not load job status.",
      failed: "Failed",
      retrying: "Waiting to retry",
      running: "Running",
      queued: "Queued",
      count: "{label}: {count}",
      empty: "No backlog.",
      oldest: " The oldest job has waited {age}."
    },
    dependencies: {
      unknown: {
        title: "Required service status is unavailable",
        description: "Refresh in a moment, and check the server logs if it continues."
      },
      configuration: {
        title: "Required service checks are not configured",
        description: "Check the server configuration, then restart it."
      },
      capacity: {
        title: "Too many checks at once; status could not be confirmed",
        description: "Refresh in a moment."
      },
      deadline: {
        title: "A required service did not respond in time",
        description: "Check the load and network of the database and object storage."
      },
      database_timeout: {
        title: "The database did not respond in time",
        description: "Check the database load and network."
      },
      database: {
        title: "Cannot connect to the database",
        description: "Check that the database is running and the connection settings are correct."
      },
      schema_pending: {
        title: "Database updates are pending",
        description: "Run the database migrations for this version."
      },
      schema_dirty: {
        title: "A database update stopped partway",
        description: "Resolve the interrupted migration, then restart the server."
      },
      schema_checksum_mismatch: {
        title: "The database update history does not match this version",
        description: "Check that this is an official release, and restore from a backup if needed."
      },
      schema_unsupported: {
        title: "The database is newer than the installed server",
        description: "Install a server version that matches the database."
      },
      object_storage_timeout: {
        title: "Object storage did not respond in time",
        description: "Check the storage server's load and network."
      },
      object_storage: {
        title: "Cannot connect to object storage",
        description: "Check that the storage server is running and its address and access keys are correct."
      }
    },
    supportBundle: {
      title: "Diagnostic file",
      description:
        "A JSON file you can attach when asking for help. It is saved only on this device, and nothing is uploaded automatically.",
      preparing: "Preparing…",
      download: "Download diagnostic file",
      failed: "Could not create the diagnostic file. Try again in a moment.",
      showContents: "Show what the file contains",
      includes: "Included",
      excludes: "Never included",
      maximum: "The file is at most {size}.",
      items: {
        "release and non-sensitive runtime identity": "Installed version and runtime name",
        "database schema and configuration fingerprint": "Database version and configuration fingerprint",
        "dependency, cleanup, and aggregate usage state": "Required services, cleanup jobs and overall usage",
        "integration kind and active/disabled counts": "Integration types and how many are in use",
        "bounded diagnostic codes and operation ID": "Diagnostic codes and operation ID",
        "Project source, Bundles, and object payloads": "Project source and stored files",
        "terminal output and runtime console text": "Terminal and console output",
        "environment values, cookies, tokens, and authorization headers":
          "Environment variables, cookies, tokens and authorization headers",
        "OIDC claims, private keys, CA PEM, and integration authentication material":
          "Sign-in claims, private keys, certificates and integration credentials",
        "request bodies, response bodies, and database application records":
          "Request and response bodies, and database records"
      }
    }
  }
);
