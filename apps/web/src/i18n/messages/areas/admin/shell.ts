import { defineMessages } from "#src/i18n/define-messages.ts";

export const shell = defineMessages(
  {
    navigation: {
      ai: "AI 어시스턴트",
      label: "시스템 관리",
      operations: "운영",
      operationsOverview: "운영 현황",
      emailDeliveries: "이메일 전송",
      maintenance: "점검 모드",
      backups: "백업과 복구",
      access: "접근 관리",
      invitations: "사용자 초대",
      mfaReset: "접근 복구",
      mfaPolicy: "2단계 인증 정책",
      oidc: "로그인 제공자",
      integrations: "연동",
      git: "Git 제공자",
      registries: "패키지 저장소",
      smtpTrust: "SMTP 인증서",
      system: "시스템",
      auditLog: "감사 로그",
      updates: "버전 관리",
      settings: "인스턴스 설정"
    },
    loadingArea: "관리자 영역을 불러오는 중",
    loadingScreen: "관리자 화면을 불러오는 중",
    adminOnly: "관리자 영역은 인스턴스 관리자 권한이 있는 계정만 사용할 수 있습니다.",
    unavailableTitle: "관리자 영역을 일시적으로 사용할 수 없습니다",
    unavailableDescription: "서버와 연결하지 못했습니다. Core 서비스가 실행 중인지 확인한 뒤 다시 시도하세요.",
    accessRequiredTitle: "관리자 권한이 필요합니다",
    backToWorkspaces: "워크스페이스로 돌아가기",
    backups: {
      tabOverview: "현황",
      tabPolicy: "자동 백업 설정",
      tabActions: "직접 실행",
      title: "백업과 복구",
      description: "문제가 생겼을 때 되돌릴 수 있도록 데이터를 주기적으로 복사해 둡니다.",
      loading: "백업 정보를 불러오는 중"
    },
    updates: {
      tabCurrent: "현재 상태",
      tabHistory: "승인 이력",
      title: "버전 관리",
      description: "설치된 버전과 업데이트 준비 상태를 확인합니다. 업데이트 자체는 서버에서 직접 실행합니다.",
      loading: "버전 정보를 불러오는 중"
    }
  },
  {
    navigation: {
      ai: "AI assistant",
      label: "System administration",
      operations: "Operations",
      operationsOverview: "Overview",
      emailDeliveries: "Email delivery",
      maintenance: "Maintenance mode",
      backups: "Backup and restore",
      access: "Access",
      invitations: "User invitations",
      mfaReset: "Access recovery",
      mfaPolicy: "Two-step verification policy",
      oidc: "Sign-in providers",
      integrations: "Integrations",
      git: "Git providers",
      registries: "Package registries",
      smtpTrust: "SMTP certificates",
      system: "System",
      auditLog: "Audit log",
      updates: "Versions",
      settings: "Instance settings"
    },
    loadingArea: "Loading the admin area",
    loadingScreen: "Loading the admin page",
    adminOnly: "Only accounts with instance administrator rights can use the admin area.",
    unavailableTitle: "The admin area is temporarily unavailable",
    unavailableDescription: "Could not reach the server. Check that the Core service is running, then try again.",
    accessRequiredTitle: "Administrator rights required",
    backToWorkspaces: "Back to workspaces",
    backups: {
      tabOverview: "Overview",
      tabPolicy: "Automatic backups",
      tabActions: "Run now",
      title: "Backup and restore",
      description: "Copies data on a schedule so you can roll back when something goes wrong.",
      loading: "Loading backup details"
    },
    updates: {
      tabCurrent: "Current status",
      tabHistory: "Approval history",
      title: "Versions",
      description: "Check the installed version and update readiness. Updates themselves are run on the server.",
      loading: "Loading version details"
    }
  }
);
