"use client";

import { AppNavigation } from "#src/app/_components/app-navigation.tsx";
import type { AppNavigationSection } from "#src/app/_components/app-navigation.tsx";

export const adminNavigationSections: readonly AppNavigationSection[] = [
  {
    label: "운영",
    items: [
      { href: "/admin/operations", icon: "operations", label: "운영 현황" },
      { href: "/admin/operations/email-deliveries", icon: "email", label: "이메일 전송" },
      { href: "/admin/operations/maintenance", icon: "maintenance", label: "점검 모드" },
      { href: "/admin/operations/backups", icon: "backup", label: "백업과 복구" }
    ]
  },
  {
    label: "접근 관리",
    items: [
      { href: "/admin/access/invitations", icon: "invitation", label: "사용자 초대" },
      { href: "/admin/access/mfa-reset", icon: "recovery", label: "접근 복구" },
      { href: "/admin/authentication/mfa", icon: "mfa", label: "2단계 인증 정책" },
      { href: "/admin/authentication/oidc", icon: "oidc", label: "로그인 제공자" }
    ]
  },
  {
    label: "연동",
    items: [
      { href: "/admin/integrations/git", icon: "git", label: "Git 제공자" },
      { href: "/admin/integrations/registries", icon: "registry", label: "패키지 저장소" },
      { href: "/admin/integrations/smtp/trust", icon: "smtp", label: "SMTP 인증서" },
      { href: "/admin/integrations/ai", icon: "ai", label: "AI 어시스턴트" }
    ]
  },
  {
    label: "시스템",
    items: [
      { href: "/admin/system/audit-log", icon: "audit", label: "감사 로그" },
      { href: "/admin/system/updates", icon: "updates", label: "버전 관리" },
      { href: "/admin/system/settings", icon: "settings", label: "인스턴스 설정" }
    ]
  }
];

export function AdminNavigation() {
  return <AppNavigation label="시스템 관리" sections={adminNavigationSections} />;
}
