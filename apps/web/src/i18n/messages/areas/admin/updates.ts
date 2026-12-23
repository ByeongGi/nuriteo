import { defineMessages } from "#src/i18n/define-messages.ts";

export const updates = defineMessages(
  {
    values: {
      "already-current": "모두 적용됨",
      "complete digest-pinned release set": "검증된 공식 이미지 묶음만 사용",
      "forward-only exact-prefix": "순서대로만 적용하고 이전 버전으로 되돌리지 않음",
      "partially-applied": "일부만 적용됨",
      "read-in-place; rewrite forbidden": "저장된 파일을 옮기거나 다시 쓰지 않음",
      "self-hosted-v1-rc-lineage": "자체 호스팅 v1 (RC)",
      "stop-before-mutation": "문제가 있으면 데이터를 바꾸기 전에 중단",
      "upgrade-required": "적용할 업데이트 있음"
    },
    blockers: {
      "configuration-registry": {
        title: "저장된 설정이 이 버전과 맞지 않습니다",
        action: "지원되는 설정 상태로 복구한 뒤 다시 확인하세요."
      },
      "database-operation": {
        title: "데이터베이스를 확인하지 못했습니다",
        action: "데이터베이스 연결을 복구한 뒤 다시 확인하세요."
      },
      "fresh-database": {
        title: "업데이트할 수 있는 기존 설치가 없습니다",
        action: "업데이트 대신 새로 설치하는 절차를 따르세요."
      },
      manifest: {
        title: "설치된 서버 파일이 올바르지 않습니다",
        action: "공식 릴리스를 다시 설치한 뒤 확인하세요."
      },
      "schema-checksum-mismatch": {
        title: "데이터베이스 업데이트 기록이 공식 릴리스와 다릅니다",
        action: "공식 기록으로 복구하세요. 이 검사를 건너뛰지 마세요."
      },
      "schema-dirty": {
        title: "이전 데이터베이스 업데이트가 중간에 멈췄습니다",
        action: "중단된 마이그레이션을 먼저 해결하세요."
      },
      "schema-source-unsupported": {
        title: "지금 버전에서 바로 업데이트할 수 없습니다",
        action: "중간 버전을 순서대로 거쳐 업데이트하세요."
      },
      "schema-unsupported": {
        title: "데이터베이스가 설치된 서버보다 새 버전입니다",
        action: "맞는 서버 버전을 설치하거나 백업에서 전체 복구하세요."
      }
    },
    states: {
      blocked: {
        badge: "업데이트 불가",
        description: "아래 문제를 해결하기 전에는 업데이트를 승인할 수 없습니다. 현재 버전은 계속 사용할 수 있습니다.",
        title: "업데이트 전에 해결할 문제가 있습니다"
      },
      current: {
        badge: "할 일 없음",
        description:
          "설치된 버전에 필요한 업데이트가 모두 적용되어 있습니다. 새 릴리스가 나왔는지는 이 화면에서 확인하지 않습니다.",
        title: "설치된 버전을 그대로 사용하면 됩니다"
      },
      ready: {
        badge: "승인 대기",
        description:
          "사전 점검을 통과했습니다. 승인을 기록한 뒤 서버에서 업데이트를 실행하세요. 실행하기 전에 백업을 만들어 두세요.",
        title: "업데이트할 준비가 되었습니다"
      }
    },
    approve: "업데이트 승인",
    installed: "설치된 버전",
    target: "업데이트할 버전",
    checkedAt: "확인한 시각 (한국 시간)",
    blockersTitle: "먼저 해결할 문제",
    blockersDescription: "해결한 뒤 이 페이지를 새로 고치면 다시 점검합니다.",
    technical: "기술 정보",
    preflight: "사전 점검",
    passed: "통과",
    stopped: "중단됨",
    blockerCode: "중단 코드",
    targetRelease: "대상 릴리스",
    schemaState: "데이터베이스 상태",
    unavailable: "확인 불가",
    schemaVersion: "데이터베이스 버전",
    migrations: "현재 {current}, 필요 {target}",
    registryVersion: "설정 형식 버전",
    schemaPolicy: "데이터베이스 변경",
    objectPolicy: "저장된 파일",
    imagePolicy: "서버 이미지",
    failurePolicy: "실패했을 때",
    deployNote: "배포 도구는 업데이트 직전에 서버 이미지와 오브젝트 스토리지를 다시 확인합니다.",
    confirmTitle: "이 업데이트를 승인할까요?",
    confirmDescription:
      "{target} 업데이트를 승인했다는 기록을 남깁니다. 업데이트는 시작되지 않으며, 서버에서 직접 실행해야 합니다. 최근 관리자 재인증이 필요합니다.",
    recording: "기록하는 중…",
    record: "승인 기록",
    history: {
      title: "승인 기록",
      description: "승인은 기록일 뿐이며, 업데이트가 실행됐다는 뜻은 아닙니다.",
      pages: "업데이트 승인 이력 페이지 이동",
      emptyTitle: "아직 승인한 업데이트가 없습니다",
      emptyBody: "업데이트할 준비가 되면 현재 상태 탭에서 승인할 수 있습니다.",
      targetRelease: "대상 릴리스",
      recordId: "기록 번호",
      approved: "{target} 업데이트 승인"
    },
    hook: {
      approved: "승인을 기록했습니다. 업데이트는 시작하지 않았습니다. 서버에서 직접 실행하세요.",
      nextPageFailed: "다음 페이지를 불러오지 못했습니다. 잠시 뒤 다시 시도하세요.",
      reauth: "보안을 위해 다시 로그인한 뒤 업데이트 승인을 다시 시도하세요.",
      forbidden: "업데이트를 승인할 관리자 권한이 없습니다.",
      changed: "준비 상태가 변경되어 승인을 기록하지 않았습니다. 페이지를 새로 고쳐 해결할 문제를 확인하세요.",
      unknown: "승인 결과를 확인할 수 없습니다. 승인 이력을 확인한 뒤 다시 시도하세요.",
      failed: "승인을 기록하지 못했습니다. 업데이트는 시작되지 않았습니다."
    }
  },
  {
    values: {
      "already-current": "All applied",
      "complete digest-pinned release set": "Only the verified official image set",
      "forward-only exact-prefix": "Applied in order only, never rolled back",
      "partially-applied": "Partly applied",
      "read-in-place; rewrite forbidden": "Stored files are never moved or rewritten",
      "self-hosted-v1-rc-lineage": "Self-hosted v1 (RC)",
      "stop-before-mutation": "Stops before changing data if anything is wrong",
      "upgrade-required": "Updates to apply"
    },
    blockers: {
      "configuration-registry": {
        title: "Stored settings do not match this version",
        action: "Restore a supported settings state, then check again."
      },
      "database-operation": {
        title: "Could not check the database",
        action: "Restore the database connection, then check again."
      },
      "fresh-database": {
        title: "There is no existing installation to update",
        action: "Follow the fresh installation steps instead."
      },
      manifest: {
        title: "The installed server files are not valid",
        action: "Reinstall the official release, then check again."
      },
      "schema-checksum-mismatch": {
        title: "The database update history differs from the official release",
        action: "Restore the official history. Do not skip this check."
      },
      "schema-dirty": {
        title: "A previous database update stopped partway",
        action: "Resolve the interrupted migration first."
      },
      "schema-source-unsupported": {
        title: "Cannot update directly from this version",
        action: "Update through the intermediate versions in order."
      },
      "schema-unsupported": {
        title: "The database is newer than the installed server",
        action: "Install a matching server version, or fully restore from a backup."
      }
    },
    states: {
      blocked: {
        badge: "Cannot update",
        description:
          "The update cannot be approved until the problems below are resolved. The current version keeps working.",
        title: "Some problems must be resolved before updating"
      },
      current: {
        badge: "Nothing to do",
        description: "All updates the installed version needs are applied. This page does not check for new releases.",
        title: "Keep using the installed version"
      },
      ready: {
        badge: "Awaiting approval",
        description:
          "Preflight checks passed. Record an approval, then run the update on the server. Make a backup before running it.",
        title: "Ready to update"
      }
    },
    approve: "Approve update",
    installed: "Installed version",
    target: "Version to update to",
    checkedAt: "Checked at (KST)",
    blockersTitle: "Resolve these first",
    blockersDescription: "Refresh this page after resolving them to check again.",
    technical: "Technical details",
    preflight: "Preflight check",
    passed: "Passed",
    stopped: "Stopped",
    blockerCode: "Stop code",
    targetRelease: "Target release",
    schemaState: "Database state",
    unavailable: "Unavailable",
    schemaVersion: "Database version",
    migrations: "Current {current}, required {target}",
    registryVersion: "Settings format version",
    schemaPolicy: "Database changes",
    objectPolicy: "Stored files",
    imagePolicy: "Server images",
    failurePolicy: "On failure",
    deployNote: "The deployment tool checks the server images and object storage again right before updating.",
    confirmTitle: "Approve this update?",
    confirmDescription:
      "Records that you approved the {target} update. The update does not start; it must be run on the server. Requires a recent administrator re-authentication.",
    recording: "Recording…",
    record: "Record approval",
    history: {
      title: "Approval records",
      description: "An approval is only a record; it does not mean the update ran.",
      pages: "Update approval history pages",
      emptyTitle: "No updates approved yet",
      emptyBody: "When an update is ready, approve it from the Current status tab.",
      targetRelease: "Target release",
      recordId: "Record number",
      approved: "Approved the {target} update"
    },
    hook: {
      approved: "Recorded the approval. The update has not started; run it on the server.",
      nextPageFailed: "Could not load the next page. Try again in a moment.",
      reauth: "For security, sign in again and approve the update again.",
      forbidden: "You do not have administrator rights to approve updates.",
      changed: "Readiness changed, so the approval was not recorded. Refresh the page to see what to resolve.",
      unknown: "Could not confirm the approval. Check the approval history, then try again.",
      failed: "Could not record the approval. The update has not started."
    }
  }
);
