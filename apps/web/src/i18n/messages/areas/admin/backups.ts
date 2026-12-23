import { defineMessages } from "#src/i18n/define-messages.ts";

export const backups = defineMessages(
  {
    invalidPolicy: "일정과 보관 개수가 허용 범위 안에 있는지 확인하세요.",
    hook: {
      saved: "백업 설정을 저장하고 감사 로그에 기록했습니다. 다음 자동 백업부터 적용됩니다.",
      queued: "{action} 작업을 대기열에 추가했습니다. 이 화면을 닫아도 계속되며, 결과는 현황의 작업 기록에 나타납니다.",
      reauth: "보안을 위해 다시 로그인한 뒤 시도하세요.",
      forbidden: "백업을 관리할 권한이 없습니다.",
      busy: "다른 백업 작업이 진행 중입니다. 끝난 뒤 다시 시도하세요.",
      conflict: "다른 곳에서 백업 설정이 변경되었습니다. 페이지를 새로 고친 뒤 다시 시도하세요.",
      failed: "요청을 완료하지 못했습니다. 페이지를 새로 고친 뒤 다시 시도하세요."
    },
    actions: {
      create: "백업 만들기",
      verify: "백업 검증",
      drill: "복구 훈련",
      prune: "오래된 백업 삭제"
    },
    overview: {
      requesting: "요청하는 중…",
      backupNow: "지금 백업",
      lastBackup: "마지막 백업",
      none: "없음",
      kept: "보관 중인 백업",
      count: "{count}개",
      automatic: "자동 백업",
      everyHours: "{hours}시간마다",
      off: "꺼짐",
      issuesTitle: "확인이 필요한 항목",
      keptDescription:
        "검증하면 백업 파일이 손상되지 않았는지 확인합니다. 실제 복구는 서버에서 nuriteo-server backup restore 명령으로 실행합니다.",
      pointDescription: "{size} · 파일 {count}개 · {retention}",
      verifyLabel: "{time} 백업 검증",
      verify: "검증",
      history: "작업 기록",
      historyPages: "백업 작업 기록 페이지 이동",
      emptyTitle: "아직 실행한 작업이 없습니다",
      emptyBody: "자동 백업이나 직접 실행한 작업이 여기에 기록됩니다.",
      manual: "관리자가 실행",
      scheduled: "자동 실행",
      errorCode: "오류 코드",
      critical: "긴급",
      warning: "주의",
      healthyBadge: "정상",
      healthyTitle: "백업이 잘 보관되고 있습니다",
      healthyDescription: "문제가 생기면 마지막 백업 시점으로 되돌릴 수 있습니다.",
      manyIssues: "백업에 확인할 문제가 {count}개 있습니다",
      manyIssuesDescription: "아래 항목을 차례로 확인하세요.",
      checkHistory: "작업 기록을 확인하세요.",
      expired: "보관 기간 지남",
      retainedAs: "{periods} 보관",
      alerts: {
        automatic_backup_paused: {
          title: "자동 백업이 꺼져 있습니다",
          description: "자동 백업 설정에서 다시 켜거나, 필요할 때마다 직접 백업하세요."
        },
        consecutive_failures: {
          title: "백업이 연속으로 실패하고 있습니다",
          description: "작업 기록에서 실패한 백업을 확인하고 백업 저장소의 연결과 남은 공간을 점검하세요."
        },
        latest_backup_overdue: {
          title: "마지막 백업이 오래되었습니다",
          description: "지금 백업한 뒤 자동 백업이 제때 실행되는지 확인하세요."
        },
        no_restore_point: {
          title: "아직 복구할 수 있는 백업이 없습니다",
          description: "지금 문제가 생기면 데이터를 되돌릴 수 없습니다. 첫 백업을 만들어 두세요."
        }
      },
      retention: {
        daily: "일간",
        monthly: "월간",
        pinned: "고정",
        weekly: "주간"
      },
      operationStates: {
        cancelled: "취소됨",
        failed: "실패",
        queued: "대기 중",
        running: "진행 중",
        succeeded: "완료"
      }
    },
    policy: {
      schedule: "백업 일정",
      automatic: "자동 백업",
      enabledDescription: "정해진 일정에 따라 백업을 만듭니다.",
      disabledDescription: "새 백업을 자동으로 만들지 않습니다. 이미 만든 백업은 유지됩니다.",
      on: "켜기",
      off: "끄기",
      interval: "백업 간격",
      intervalDescription: "마지막 실행부터 다음 백업까지의 시간입니다.",
      hours: "시간",
      days: "일",
      times: "회",
      items: "개",
      baseTime: "기준 시각",
      baseTimeDescription: "사용자가 적은 시간으로 정하면 좋습니다.",
      backupTime: "백업 기준 시각",
      backupTimezone: "백업 기준 시간대",
      retention: "보관할 백업 수",
      retentionDescription:
        "개수를 넘는 오래된 백업은 삭제 대상이 됩니다. 개수를 줄이면 되돌릴 수 있는 시점도 줄어듭니다.",
      daily: "일간 백업",
      dailyDescription: "하루에 하나씩 남깁니다.",
      weekly: "주간 백업",
      weeklyDescription: "일주일에 하나씩 남깁니다.",
      monthly: "월간 백업",
      monthlyDescription: "한 달에 하나씩 남깁니다.",
      failed: "실패한 백업 기록",
      failedDescription: "원인을 확인할 수 있도록 남겨 둡니다.",
      multipart: "끝나지 않은 업로드 정리",
      multipartDescription: "이 시간이 지나도 끝나지 않은 업로드를 지웁니다.",
      alerts: "경고 기준",
      warning: "주의로 표시",
      warningDescription: "이 시간 동안 성공한 백업이 없을 때입니다.",
      critical: "긴급으로 표시",
      criticalDescription: "백업이 연달아 이만큼 실패했을 때입니다.",
      drill: "정기 복구 훈련",
      drillDescription: "백업으로 실제 복구할 수 있는지 별도 공간에서 주기적으로 확인합니다.",
      drillFrequency: "훈련 주기",
      drillFrequencyLabel: "복구 훈련 주기",
      drillTime: "복구 훈련 기준 시각",
      drillTimezone: "복구 훈련 기준 시간대",
      saving: "저장하는 중…",
      save: "백업 설정 저장",
      unsaved: "저장하지 않은 변경이 있습니다. ",
      reauth: "최근 관리자 재인증이 필요합니다.",
      retentionMode: "{label} 보관 방식",
      limited: "개수 지정",
      unlimited: "모두 보관",
      countLabel: "{label} 개수",
      timezones: {
        "Asia/Seoul": "대한민국 표준시 (Asia/Seoul)",
        UTC: "협정 세계시 (UTC)",
        "Asia/Tokyo": "일본 표준시 (Asia/Tokyo)",
        "Europe/London": "영국 시간 (Europe/London)",
        "America/New_York": "미국 동부 시간 (America/New_York)"
      },
      drillFrequencies: {
        off: "사용 안 함",
        weekly: "매주",
        monthly: "매월",
        quarterly: "분기마다"
      }
    },
    runNow: {
      title: "직접 실행",
      description: "한 번에 하나씩 실행됩니다. 최근 관리자 재인증이 필요합니다.",
      backupNow: "지금 백업",
      backupNowDescription: "현재 데이터로 백업을 하나 만듭니다. 업데이트나 큰 변경 전에 실행하세요.",
      drill: "복구 훈련",
      drillDescription:
        "가장 최근 백업을 별도 공간에 복원해 실제로 되돌릴 수 있는지 확인합니다. 운영 중인 데이터는 바뀌지 않습니다.",
      runDrill: "복구 훈련 실행",
      prune: "오래된 백업 삭제",
      nothingToPrune: "보관 기간이 지나 삭제할 백업이 없습니다.",
      expiredTitle: "보관 기간이 지난 백업 {count}개",
      pruneDescription: "삭제한 백업으로는 다시 복구할 수 없습니다. 보관 기간이 남은 백업은 그대로 유지됩니다.",
      deleteCount: "{count}개 삭제",
      confirmTitle: "오래된 백업 {count}개를 삭제할까요?",
      confirmDescription:
        "삭제한 백업은 되살릴 수 없고, 그 시점으로 복구할 수도 없습니다. 보관 기간이 남은 백업은 유지됩니다.",
      requesting: "요청하는 중…"
    }
  },
  {
    invalidPolicy: "Check that the schedule and retention counts are within the allowed range.",
    hook: {
      saved:
        "Saved the backup settings and recorded the change in the audit log. They apply from the next automatic backup.",
      queued:
        "Queued: {action}. It continues even if you close this page, and the result appears in the overview's job history.",
      reauth: "For security, sign in again and try again.",
      forbidden: "You do not have permission to manage backups.",
      busy: "Another backup operation is running. Try again when it finishes.",
      conflict: "The backup settings were changed elsewhere. Refresh the page and try again.",
      failed: "Could not complete the request. Refresh the page and try again."
    },
    actions: {
      create: "Create backup",
      verify: "Verify backup",
      drill: "Restore drill",
      prune: "Delete old backups"
    },
    overview: {
      requesting: "Requesting…",
      backupNow: "Back up now",
      lastBackup: "Last backup",
      none: "None",
      kept: "Stored backups",
      count: "{count}",
      automatic: "Automatic backups",
      everyHours: "Every {hours} h",
      off: "Off",
      issuesTitle: "Needs attention",
      keptDescription:
        "Verifying checks that a backup file is not damaged. Actual restores run on the server with the nuriteo-server backup restore command.",
      pointDescription: "{size} · {count} files · {retention}",
      verifyLabel: "Verify the {time} backup",
      verify: "Verify",
      history: "Job history",
      historyPages: "Backup job history pages",
      emptyTitle: "No jobs yet",
      emptyBody: "Automatic and manual jobs are recorded here.",
      manual: "Run by an administrator",
      scheduled: "Run automatically",
      errorCode: "Error code",
      critical: "Critical",
      warning: "Warning",
      healthyBadge: "Healthy",
      healthyTitle: "Backups are being kept",
      healthyDescription: "If something goes wrong, you can roll back to the last backup.",
      manyIssues: "{count} backup issues need attention",
      manyIssuesDescription: "Check the items below in order.",
      checkHistory: "Check the job history.",
      expired: "Past retention",
      retainedAs: "Kept as {periods}",
      alerts: {
        automatic_backup_paused: {
          title: "Automatic backups are off",
          description: "Turn them back on in the automatic backup settings, or back up manually when needed."
        },
        consecutive_failures: {
          title: "Backups keep failing",
          description:
            "Check the failed backups in the job history, and check the backup storage connection and free space."
        },
        latest_backup_overdue: {
          title: "The last backup is old",
          description: "Back up now, then check that automatic backups run on time."
        },
        no_restore_point: {
          title: "There is no backup to restore yet",
          description: "If something goes wrong now, data cannot be rolled back. Create a first backup."
        }
      },
      retention: {
        daily: "daily",
        monthly: "monthly",
        pinned: "pinned",
        weekly: "weekly"
      },
      operationStates: {
        cancelled: "Cancelled",
        failed: "Failed",
        queued: "Queued",
        running: "Running",
        succeeded: "Done"
      }
    },
    policy: {
      schedule: "Backup schedule",
      automatic: "Automatic backups",
      enabledDescription: "Creates backups on a schedule.",
      disabledDescription: "No new backups are created automatically. Existing backups are kept.",
      on: "On",
      off: "Off",
      interval: "Backup interval",
      intervalDescription: "Time from the last run to the next backup.",
      hours: "h",
      days: "days",
      times: "times",
      items: "items",
      baseTime: "Start time",
      baseTimeDescription: "Pick a time when few people are using the service.",
      backupTime: "Backup start time",
      backupTimezone: "Backup time zone",
      retention: "Backups to keep",
      retentionDescription:
        "Older backups beyond these counts are deleted. Lower counts mean fewer points to roll back to.",
      daily: "Daily backups",
      dailyDescription: "Keeps one per day.",
      weekly: "Weekly backups",
      weeklyDescription: "Keeps one per week.",
      monthly: "Monthly backups",
      monthlyDescription: "Keeps one per month.",
      failed: "Failed backup records",
      failedDescription: "Kept so you can find the cause.",
      multipart: "Clean up unfinished uploads",
      multipartDescription: "Deletes uploads still unfinished after this long.",
      alerts: "Alert thresholds",
      warning: "Mark as warning",
      warningDescription: "When no backup has succeeded for this long.",
      critical: "Mark as critical",
      criticalDescription: "When backups fail this many times in a row.",
      drill: "Scheduled restore drills",
      drillDescription: "Regularly checks, in a separate space, that backups can actually be restored.",
      drillFrequency: "Drill frequency",
      drillFrequencyLabel: "Restore drill frequency",
      drillTime: "Restore drill start time",
      drillTimezone: "Restore drill time zone",
      saving: "Saving…",
      save: "Save backup settings",
      unsaved: "You have unsaved changes. ",
      reauth: "Requires a recent administrator re-authentication.",
      retentionMode: "{label} retention",
      limited: "Set a count",
      unlimited: "Keep all",
      countLabel: "{label} count",
      timezones: {
        "Asia/Seoul": "Korea Standard Time (Asia/Seoul)",
        UTC: "Coordinated Universal Time (UTC)",
        "Asia/Tokyo": "Japan Standard Time (Asia/Tokyo)",
        "Europe/London": "UK time (Europe/London)",
        "America/New_York": "US Eastern Time (America/New_York)"
      },
      drillFrequencies: {
        off: "Off",
        weekly: "Weekly",
        monthly: "Monthly",
        quarterly: "Quarterly"
      }
    },
    runNow: {
      title: "Run now",
      description: "Runs one at a time. Requires a recent administrator re-authentication.",
      backupNow: "Back up now",
      backupNowDescription: "Creates a backup of the current data. Run it before an update or a large change.",
      drill: "Restore drill",
      drillDescription:
        "Restores the latest backup into a separate space to confirm it can really be restored. Live data is not changed.",
      runDrill: "Run restore drill",
      prune: "Delete old backups",
      nothingToPrune: "No backups are past retention.",
      expiredTitle: "{count} backups past retention",
      pruneDescription: "Deleted backups cannot be restored from. Backups still within retention are kept.",
      deleteCount: "Delete {count}",
      confirmTitle: "Delete {count} old backups?",
      confirmDescription:
        "Deleted backups cannot be recovered, and you cannot restore to those points. Backups still within retention are kept.",
      requesting: "Requesting…"
    }
  }
);
