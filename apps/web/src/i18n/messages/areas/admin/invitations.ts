import { defineMessages } from "#src/i18n/define-messages.ts";

export const invitations = defineMessages(
  {
    schema: {
      emailRequired: "이메일을 입력하세요.",
      expirationRequired: "유효 기간을 선택하세요."
    },
    hook: {
      refreshFailed: "요청은 처리되었지만 최신 초대 내역을 불러오지 못했습니다. 페이지를 새로고침해 주세요.",
      reissued: "새 계정 활성화 이메일을 전송 대기열에 추가했습니다. 이전 링크는 더 이상 쓸 수 없습니다.",
      revoked: "{email} 초대를 취소했습니다.",
      queued: "계정 활성화 이메일을 전송 대기열에 추가했습니다."
    },
    invite: "사용자 초대하기",
    title: "사용자 초대",
    description: "초대받은 사람은 활성화 링크로 계정을 만듭니다.",
    newLink: "새 활성화 링크",
    newLinkDescription:
      "지금만 볼 수 있습니다. 복사해서 초대한 사람에게 전달하세요. 이전 링크는 더 이상 쓸 수 없습니다.",
    close: "닫기",
    link: "활성화 링크",
    emptyTitle: "아직 초대한 사용자가 없습니다",
    emptyBody: "이메일 주소만 있으면 초대할 수 있습니다.",
    back: "돌아가기",
    revoking: "취소하는 중…",
    revoke: "초대 취소",
    revokeDescription: "{email}에 보낸 활성화 링크를 바로 쓸 수 없게 됩니다. 되돌릴 수 없지만 새로 초대할 수 있습니다.",
    revokeTitle: "초대를 취소할까요?",
    searchPage: "이 페이지에서 이메일 검색",
    search: "이메일 검색",
    loading: "불러오는 중…",
    next: "다음",
    previous: "이전",
    searchLabel: "초대 검색",
    statusLabel: "초대 상태",
    page: "{page}페이지",
    pages: "사용자 초대 페이지 이동",
    pageOnlyHint: "이 페이지에 있는 초대만 검색합니다. 다른 페이지도 확인해 보세요.",
    changeFilters: "이메일이나 상태를 바꿔 보세요.",
    noMatch: "조건에 맞는 초대가 없습니다",
    clearFilters: "검색 조건 지우기",
    history: "사용자 초대 내역",
    validUntil: "{time}까지 유효",
    reissueLabel: "{email} 링크 다시 발급",
    reissue: "링크 다시 발급",
    revokeLabel: "{email} 초대 취소",
    newDescription:
      "메일 서버가 설정되어 있으면 활성화 링크를 이메일로 보냅니다. 아니면 링크를 직접 복사해 전달합니다.",
    email: "이메일",
    expiration: "유효 기간",
    expirationDescription: "기간이 지나면 새로 초대해야 합니다.",
    issuing: "발급 중…",
    issue: "초대 발급",
    ready: "활성화 링크가 준비되었습니다",
    readyDescription: "지금만 볼 수 있습니다. 복사해서 초대한 사람에게 전달하세요. 한 번만 사용할 수 있습니다.",
    another: "다른 사용자 초대",
    list: "초대 목록 보기",
    statuses: {
      pending: "대기 중",
      accepted: "가입 완료",
      expired: "만료됨",
      revoked: "취소됨",
      superseded: "다시 발급됨"
    },
    allStatuses: "모든 상태",
    expirations: {
      "86400": "1일",
      "604800": "7일",
      "1209600": "14일",
      "2592000": "30일"
    }
  },
  {
    schema: {
      emailRequired: "Enter an email address.",
      expirationRequired: "Choose how long the link stays valid."
    },
    hook: {
      refreshFailed: "The request went through, but the latest invitations could not be loaded. Refresh the page.",
      reissued: "Queued a new account activation email. The previous link no longer works.",
      revoked: "Cancelled the invitation for {email}.",
      queued: "Queued the account activation email."
    },
    invite: "Invite a user",
    title: "User invitations",
    description: "Invitees create their account with an activation link.",
    newLink: "New activation link",
    newLinkDescription:
      "You can see this only now. Copy it and send it to the person you invited. The previous link no longer works.",
    close: "Close",
    link: "Activation link",
    emptyTitle: "No one has been invited yet",
    emptyBody: "All you need is an email address.",
    back: "Back",
    revoking: "Cancelling…",
    revoke: "Cancel invitation",
    revokeDescription:
      "The activation link sent to {email} stops working right away. This cannot be undone, but you can invite them again.",
    revokeTitle: "Cancel this invitation?",
    searchPage: "Search emails on this page",
    search: "Search emails",
    loading: "Loading…",
    next: "Next",
    previous: "Previous",
    searchLabel: "Search invitations",
    statusLabel: "Invitation status",
    page: "Page {page}",
    pages: "User invitation pages",
    pageOnlyHint: "Only invitations on this page are searched. Check the other pages too.",
    changeFilters: "Try another email or status.",
    noMatch: "No matching invitations",
    clearFilters: "Clear filters",
    history: "User invitation history",
    validUntil: "Valid until {time}",
    reissueLabel: "Reissue the link for {email}",
    reissue: "Reissue link",
    revokeLabel: "Cancel the invitation for {email}",
    newDescription:
      "If a mail server is configured, the activation link is emailed. Otherwise, copy the link and send it yourself.",
    email: "Email",
    expiration: "Valid for",
    expirationDescription: "After this, you need to invite them again.",
    issuing: "Issuing…",
    issue: "Issue invitation",
    ready: "The activation link is ready",
    readyDescription: "You can see this only now. Copy it and send it to the person you invited. It works once.",
    another: "Invite another user",
    list: "View invitations",
    statuses: {
      pending: "Pending",
      accepted: "Joined",
      expired: "Expired",
      revoked: "Cancelled",
      superseded: "Reissued"
    },
    allStatuses: "All statuses",
    expirations: {
      "86400": "1 day",
      "604800": "7 days",
      "1209600": "14 days",
      "2592000": "30 days"
    }
  }
);
