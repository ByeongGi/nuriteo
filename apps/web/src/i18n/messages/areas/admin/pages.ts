import { defineMessages } from "#src/i18n/define-messages.ts";

export const pages = defineMessages(
  {
    accessInvitationsNew: {
      title: "사용자 초대하기"
    },
    accessInvitations: {
      title: "사용자 초대",
      unavailableTitle: "초대를 일시적으로 불러올 수 없습니다",
      unavailableDescription: "초대 목록을 안전하게 불러오지 못했습니다."
    },
    accessMfaReset: {
      title: "접근 복구",
      unavailableTitle: "접근 복구를 일시적으로 사용할 수 없습니다",
      unavailableDescription: "화면을 불러오지 못했습니다. 변경된 계정은 없습니다."
    },
    authenticationMfa: {
      title: "2단계 인증 정책",
      unavailableTitle: "2단계 인증 정책을 일시적으로 사용할 수 없습니다",
      unavailableDescription: "정책을 안전하게 불러오지 못했습니다. 변경된 정책은 없습니다."
    },
    authenticationOidcNew: {
      title: "로그인 제공자 추가"
    },
    authenticationOidc: {
      title: "로그인 제공자",
      unavailableTitle: "로그인 제공자를 일시적으로 사용할 수 없습니다",
      unavailableDescription: "변경된 제공자 설정이나 자격 증명은 없습니다."
    },
    integrationsGitNew: {
      title: "Git 제공자 추가"
    },
    integrationsGit: {
      title: "Git 제공자",
      unavailableTitle: "Git 제공자를 일시적으로 사용할 수 없습니다",
      unavailableDescription: "변경된 제공자 설정은 없습니다."
    },
    integrationsRegistriesNew: {
      title: "패키지 저장소 추가"
    },
    integrationsRegistries: {
      title: "패키지 저장소",
      unavailableTitle: "패키지 저장소를 일시적으로 사용할 수 없습니다",
      unavailableDescription: "변경된 저장소 경로나 자격 증명은 없습니다."
    },
    integrationsSmtpTrust: {
      title: "SMTP 인증서",
      unavailableTitle: "SMTP 인증서 정보를 불러올 수 없습니다",
      unavailableDescription: "기존 인증서 설정은 변경되지 않았습니다."
    },
    operationsBackupsActions: {
      title: "백업 직접 실행",
      unavailableTitle: "백업 작업을 불러올 수 없습니다",
      unavailableDescription: "실행된 작업은 없습니다. 잠시 뒤 다시 시도하세요."
    },
    operationsBackups: {
      title: "백업과 복구",
      unavailableTitle: "백업 현황을 불러올 수 없습니다",
      unavailableDescription: "백업과 설정은 그대로 유지됩니다. 잠시 뒤 다시 시도하세요."
    },
    operationsBackupsPolicy: {
      title: "자동 백업 설정",
      unavailableTitle: "백업 설정을 불러올 수 없습니다",
      unavailableDescription: "변경된 설정은 없습니다. 잠시 뒤 다시 시도하세요."
    },
    operationsEmailDeliveries: {
      title: "이메일 전송",
      unavailableTitle: "이메일 전송 내역을 불러올 수 없습니다",
      unavailableDescription: "다시 보내거나 취소한 이메일은 없습니다. 잠시 뒤 다시 시도하세요."
    },
    operationsMaintenance: {
      title: "점검 모드",
      unavailableTitle: "점검 모드 상태를 불러올 수 없습니다",
      unavailableDescription: "변경된 내용은 없습니다. 잠시 뒤 다시 시도하세요."
    },
    operations: {
      title: "운영 현황",
      unavailableTitle: "운영 상태를 일시적으로 불러올 수 없습니다",
      unavailableDescription: "서버가 응답하지 않았습니다. 잠시 뒤 다시 시도하고, 계속되면 서버 로그를 확인하세요."
    },
    operationsStorageCleanup: {
      title: "저장 공간 정리",
      unavailableTitle: "저장 공간 정리 상태를 불러올 수 없습니다",
      unavailableDescription: "삭제된 파일은 없습니다. 잠시 뒤 다시 시도하세요."
    },
    home: {
      title: "관리자 홈"
    },
    systemAuditLog: {
      title: "감사 로그",
      unavailableTitle: "감사 로그를 불러올 수 없습니다",
      unavailableDescription: "기록은 그대로 보관되어 있습니다. 잠시 뒤 다시 시도하세요."
    },
    systemSettings: {
      title: "인스턴스 설정",
      unavailableTitle: "인스턴스 설정을 불러올 수 없습니다",
      unavailableDescription: "변경된 설정은 없습니다. 잠시 뒤 다시 시도하세요."
    },
    systemUpdatesHistory: {
      title: "업데이트 승인 이력",
      unavailableTitle: "승인 이력을 불러올 수 없습니다",
      unavailableDescription: "기록은 그대로 보관되어 있습니다. 잠시 뒤 다시 시도하세요."
    },
    systemUpdates: {
      title: "버전 관리",
      unavailableTitle: "업데이트 준비 상태를 불러올 수 없습니다",
      unavailableDescription: "승인되거나 시작된 업데이트는 없습니다. 잠시 뒤 다시 시도하세요."
    }
  },
  {
    accessInvitationsNew: {
      title: "Invite a user"
    },
    accessInvitations: {
      title: "User invitations",
      unavailableTitle: "Invitations are temporarily unavailable",
      unavailableDescription: "The invitation list could not be loaded safely."
    },
    accessMfaReset: {
      title: "Access recovery",
      unavailableTitle: "Access recovery is temporarily unavailable",
      unavailableDescription: "The page could not be loaded. No accounts were changed."
    },
    authenticationMfa: {
      title: "Two-step verification policy",
      unavailableTitle: "The two-step verification policy is temporarily unavailable",
      unavailableDescription: "The policy could not be loaded safely. No policy was changed."
    },
    authenticationOidcNew: {
      title: "Add a sign-in provider"
    },
    authenticationOidc: {
      title: "Sign-in providers",
      unavailableTitle: "Sign-in providers are temporarily unavailable",
      unavailableDescription: "No provider settings or credentials were changed."
    },
    integrationsGitNew: {
      title: "Add a Git provider"
    },
    integrationsGit: {
      title: "Git providers",
      unavailableTitle: "Git providers are temporarily unavailable",
      unavailableDescription: "No provider settings were changed."
    },
    integrationsRegistriesNew: {
      title: "Add a package registry"
    },
    integrationsRegistries: {
      title: "Package registries",
      unavailableTitle: "Package registries are temporarily unavailable",
      unavailableDescription: "No registry paths or credentials were changed."
    },
    integrationsSmtpTrust: {
      title: "SMTP certificates",
      unavailableTitle: "SMTP certificate details could not be loaded",
      unavailableDescription: "Existing certificate settings were not changed."
    },
    operationsBackupsActions: {
      title: "Run a backup",
      unavailableTitle: "Backup operations could not be loaded",
      unavailableDescription: "Nothing was run. Try again in a moment."
    },
    operationsBackups: {
      title: "Backup and restore",
      unavailableTitle: "Backup status could not be loaded",
      unavailableDescription: "Backups and settings are unchanged. Try again in a moment."
    },
    operationsBackupsPolicy: {
      title: "Automatic backups",
      unavailableTitle: "Backup settings could not be loaded",
      unavailableDescription: "No settings were changed. Try again in a moment."
    },
    operationsEmailDeliveries: {
      title: "Email delivery",
      unavailableTitle: "Email delivery history could not be loaded",
      unavailableDescription: "No email was resent or cancelled. Try again in a moment."
    },
    operationsMaintenance: {
      title: "Maintenance mode",
      unavailableTitle: "Maintenance mode status could not be loaded",
      unavailableDescription: "Nothing was changed. Try again in a moment."
    },
    operations: {
      title: "Operations",
      unavailableTitle: "Operations status is temporarily unavailable",
      unavailableDescription:
        "The server did not respond. Try again in a moment, and check the server logs if it keeps happening."
    },
    operationsStorageCleanup: {
      title: "Storage cleanup",
      unavailableTitle: "Storage cleanup status could not be loaded",
      unavailableDescription: "No files were deleted. Try again in a moment."
    },
    home: {
      title: "Admin home"
    },
    systemAuditLog: {
      title: "Audit log",
      unavailableTitle: "The audit log could not be loaded",
      unavailableDescription: "Records are kept as they were. Try again in a moment."
    },
    systemSettings: {
      title: "Instance settings",
      unavailableTitle: "Instance settings could not be loaded",
      unavailableDescription: "No settings were changed. Try again in a moment."
    },
    systemUpdatesHistory: {
      title: "Update approval history",
      unavailableTitle: "Approval history could not be loaded",
      unavailableDescription: "Records are kept as they were. Try again in a moment."
    },
    systemUpdates: {
      title: "Versions",
      unavailableTitle: "Update readiness could not be loaded",
      unavailableDescription: "No update was approved or started. Try again in a moment."
    }
  }
);
