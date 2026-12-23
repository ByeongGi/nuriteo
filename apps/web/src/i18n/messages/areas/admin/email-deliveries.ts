import { defineMessages } from "#src/i18n/define-messages.ts";

export const emailDeliveries = defineMessages(
  {
    title: "이메일 전송",
    description:
      "초대와 보안 알림이 잘 전달됐는지 확인하고, 보내지 못한 이메일을 다시 보냅니다. 이메일 본문은 표시하지 않습니다.",
    smtpSettings: "SMTP 설정 보기",
    smtpOffBadge: "이메일 꺼짐",
    smtpOffTitle: "지금은 이메일을 보낼 수 없습니다",
    smtpOffDescription:
      "메일 서버(SMTP)가 연결되어 있지 않습니다. 앱 안의 알림은 계속 전달되며, 초대는 링크를 직접 전달해야 합니다.",
    history: "전송 내역",
    stateLabel: "전송 상태",
    pages: "이메일 전송 내역 페이지 이동",
    emptyTitle: "'{state}' 상태인 이메일이 없습니다",
    unknownFailure: "원인을 확인하지 못했습니다",
    retryLabel: "{email} 다시 보내기",
    retry: "다시 보내기",
    cancelLabel: "{email} 전송 취소",
    cancel: "전송 취소",
    attempts: "시도 횟수",
    attemptCount: "{count}회",
    smtpCode: "메일 서버 응답 코드",
    none: "없음",
    templateCode: "이메일 종류 코드",
    resource: "연결된 항목",
    deliveryId: "전송 번호",
    notification: "알림",
    back: "돌아가기",
    canceling: "취소하는 중…",
    cancelTitle: "이 이메일을 보내지 않을까요?",
    cancelDescription:
      "{email} 주소로 보낼 이메일을 취소합니다. 되돌릴 수 없습니다. 초대나 계정은 그대로 유지됩니다. 최근 관리자 재인증이 필요합니다.",
    requesting: "요청하는 중…",
    retryTitle: "이메일을 다시 보낼까요?",
    retryDescription:
      "{email} 주소로 다시 보냅니다. 이미 받은 경우 같은 이메일이 한 번 더 도착할 수 있습니다. 최근 관리자 재인증이 필요합니다.",
    states: {
      dead_letter: {
        label: "보내지 못함",
        empty: "모두 보냈거나 보내는 중입니다. 보내지 못한 이메일이 생기면 여기에서 다시 보낼 수 있습니다."
      },
      retry_wait: {
        label: "다시 시도 예정",
        empty: "일시적인 오류로 다시 시도할 이메일이 여기에 나타납니다."
      },
      pending: {
        label: "보낼 예정",
        empty: "차례를 기다리는 이메일이 여기에 나타납니다."
      },
      sending: {
        label: "보내는 중",
        empty: "지금 메일 서버로 보내고 있는 이메일이 여기에 나타납니다."
      },
      sent: {
        label: "보냄",
        empty: "초대나 보안 알림을 이메일로 보내면 여기에 나타납니다."
      },
      canceled: {
        label: "전송 취소",
        empty: "관리자가 전송을 취소한 이메일이 여기에 나타납니다."
      }
    },
    templates: {
      "access-token-lifecycle-v1": "액세스 토큰 알림",
      "activation.invited": "계정 초대",
      "identity.access.changed": "접근 권한 변경 알림",
      "identity.access_changed": "접근 권한 변경 알림",
      "identity.changed": "계정 변경 알림",
      "identity.password.changed": "비밀번호 변경 알림",
      "identity.password_changed": "비밀번호 변경 알림",
      "mfa.enrollment_required": "2단계 인증 등록 요청",
      "organization.invited": "조직 초대"
    },
    failures: {
      ambiguous: "메일 서버가 받았는지 확인하지 못했습니다",
      permanent: "메일 서버가 거부했습니다. 받는 주소를 확인하세요",
      transient: "메일 서버가 일시적으로 응답하지 않았습니다"
    },
    hook: {
      retried: "{email} 주소로 다시 보내도록 요청했습니다. 진행 상황은 '보낼 예정'에서 확인하세요.",
      canceled: "{email} 주소로 보낼 이메일을 취소했습니다.",
      reauth: "보안을 위해 다시 로그인한 뒤 다시 시도하세요.",
      forbidden: "이 이메일을 관리할 권한이 없습니다.",
      changed: "전송 상태가 변경되었을 수 있습니다. 페이지를 새로 고쳐 확인하세요.",
      handled: "이미 처리된 이메일입니다. 페이지를 새로 고쳐 확인하세요.",
      failed: "요청을 완료하지 못했습니다. 잠시 뒤 다시 시도하세요."
    }
  },
  {
    title: "Email delivery",
    description:
      "Check that invitations and security notifications were delivered, and resend email that failed. Message bodies are not shown.",
    smtpSettings: "View SMTP settings",
    smtpOffBadge: "Email off",
    smtpOffTitle: "Email cannot be sent right now",
    smtpOffDescription:
      "No mail server (SMTP) is connected. In-app notifications still arrive, and invitation links must be shared directly.",
    history: "Delivery history",
    stateLabel: "Delivery status",
    pages: "Email delivery history pages",
    emptyTitle: "No email is '{state}'",
    unknownFailure: "The cause could not be determined",
    retryLabel: "Resend to {email}",
    retry: "Resend",
    cancelLabel: "Cancel delivery to {email}",
    cancel: "Cancel delivery",
    attempts: "Attempts",
    attemptCount: "{count}",
    smtpCode: "Mail server response code",
    none: "None",
    templateCode: "Email type code",
    resource: "Related item",
    deliveryId: "Delivery number",
    notification: "Notification",
    back: "Back",
    canceling: "Cancelling…",
    cancelTitle: "Cancel this email?",
    cancelDescription:
      "Cancels the email to {email}. This cannot be undone. Invitations and accounts are not affected. Requires a recent administrator re-authentication.",
    requesting: "Requesting…",
    retryTitle: "Resend this email?",
    retryDescription:
      "Sends it to {email} again. If it already arrived, the same email may arrive twice. Requires a recent administrator re-authentication.",
    states: {
      dead_letter: {
        label: "Failed",
        empty: "Everything was sent or is sending. Email that fails to send can be resent from here."
      },
      retry_wait: {
        label: "Retry scheduled",
        empty: "Email waiting to retry after a temporary error appears here."
      },
      pending: {
        label: "Queued",
        empty: "Email waiting its turn appears here."
      },
      sending: {
        label: "Sending",
        empty: "Email being sent to the mail server right now appears here."
      },
      sent: {
        label: "Sent",
        empty: "Invitations and security notifications sent by email appear here."
      },
      canceled: {
        label: "Cancelled",
        empty: "Email whose delivery an administrator cancelled appears here."
      }
    },
    templates: {
      "access-token-lifecycle-v1": "Access token notice",
      "activation.invited": "Account invitation",
      "identity.access.changed": "Access change notice",
      "identity.access_changed": "Access change notice",
      "identity.changed": "Account change notice",
      "identity.password.changed": "Password change notice",
      "identity.password_changed": "Password change notice",
      "mfa.enrollment_required": "Two-step verification setup request",
      "organization.invited": "Organization invitation"
    },
    failures: {
      ambiguous: "Could not confirm the mail server received it",
      permanent: "The mail server refused it. Check the recipient address",
      transient: "The mail server did not respond for a while"
    },
    hook: {
      retried: "Asked to resend to {email}. Track it under 'Queued'.",
      canceled: "Cancelled the email to {email}.",
      reauth: "For security, sign in again and try again.",
      forbidden: "You do not have permission to manage this email.",
      changed: "The delivery status may have changed. Refresh the page to check.",
      handled: "This email was already handled. Refresh the page to check.",
      failed: "Could not complete the request. Try again in a moment."
    }
  }
);
