import type { NotificationInboxItem } from "@nuriteo/api-client";

interface NotificationCopy {
  readonly action?: { readonly href: string; readonly label: string };
  readonly summary: string;
  readonly title: string;
}

// The API sends fixed English text, so known events are worded here by their code.
const eventCopy: Readonly<Partial<Record<string, NotificationCopy>>> = {
  "access_token.created": { summary: "직접 만든 토큰이 아니라면 바로 폐기하세요.", title: "새 토큰을 만들었습니다" },
  "access_token.revoked": { summary: "이 토큰을 쓰던 도구와 자동화는 더 이상 접근할 수 없습니다.", title: "토큰을 폐기했습니다" },
  "access_token.rotated": { summary: "이전 값은 더 이상 쓸 수 없습니다. 이 토큰을 쓰던 곳에 새 값을 넣으세요.", title: "토큰 값을 교체했습니다" },
  "mfa.enrollment_required": {
    action: { href: "/account/security", label: "2단계 인증 켜기" },
    summary: "관리자가 2단계 인증을 필수로 정했습니다. 기한 안에 켜지 않으면 다른 화면을 열 수 없습니다.",
    title: "2단계 인증을 켜야 합니다"
  },
  "organization.invited": { summary: "초대 메일의 링크를 열어 수락하거나 거절하세요.", title: "조직 워크스페이스에 초대받았습니다" }
};

const classificationCopy: Readonly<Record<NotificationInboxItem["classification"], NotificationCopy>> = {
  account_access: { summary: "직접 바꾼 것이 아니라면 관리자에게 알리세요.", title: "계정이나 접근 권한이 바뀌었습니다" },
  collaboration: { summary: "함께 쓰는 워크스페이스나 프로젝트를 확인하세요.", title: "협업 소식이 있습니다" },
  critical_security: { summary: "직접 한 일이 아니라면 관리자에게 바로 알리세요.", title: "계정 보안을 확인하세요" },
  operations: { summary: "관리자 콘솔의 운영 현황을 확인하세요.", title: "서버 운영 소식이 있습니다" }
};

export function notificationCopy(item: Pick<NotificationInboxItem, "classification" | "eventCode">): NotificationCopy {
  return eventCopy[item.eventCode] ?? classificationCopy[item.classification];
}
