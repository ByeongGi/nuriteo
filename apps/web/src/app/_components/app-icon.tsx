import type { ReactNode } from "react";

export type AppIconName =
  | "account"
  | "admin"
  | "ai"
  | "audit"
  | "backup"
  | "check"
  | "chevrons"
  | "close"
  | "email"
  | "exit"
  | "git"
  | "help"
  | "home"
  | "invitation"
  | "maintenance"
  | "members"
  | "menu"
  | "mfa"
  | "notification"
  | "oidc"
  | "operations"
  | "plus"
  | "projects"
  | "recovery"
  | "registry"
  | "search"
  | "settings"
  | "smtp"
  | "teams"
  | "updates";

const ICON_PATHS: Record<AppIconName, ReactNode> = {
  ai: (
    <>
      <path d="M7 2.5 8.3 6l3.2 1.3-3.2 1.3L7 12 5.7 8.6 2.5 7.3 5.7 6z" />
      <path d="M12 2v2.5M10.75 3.25h2.5M12 10.75v2.5M10.75 12h2.5" />
    </>
  ),
  account: (
    <>
      <circle cx="8" cy="5.25" r="2.75" />
      <path d="M2.75 14a5.25 5.25 0 0 1 10.5 0" />
    </>
  ),
  admin: (
    <>
      <path d="M8 1.75 3 3.8v3.7c0 3.15 1.95 5.35 5 6.75 3.05-1.4 5-3.6 5-6.75V3.8Z" />
      <path d="M8 5.5v3M8 10.75v.01" />
    </>
  ),
  check: <path d="m3.5 8.5 3 3 6-7" />,
  chevrons: <path d="m5 6 3-3 3 3M5 10l3 3 3-3" />,
  exit: <path d="M6.5 2.5h-4v11h4M6 8h7.5M10.75 5.25 13.5 8l-2.75 2.75" />,
  home: (
    <>
      <rect x="2.25" y="2.25" width="4.5" height="4.5" rx="1" />
      <rect x="9.25" y="2.25" width="4.5" height="4.5" rx="1" />
      <rect x="2.25" y="9.25" width="4.5" height="4.5" rx="1" />
      <rect x="9.25" y="9.25" width="4.5" height="4.5" rx="1" />
    </>
  ),
  members: (
    <>
      <circle cx="8" cy="5" r="2.25" />
      <path d="M3.5 13c.35-2.25 2-3.5 4.5-3.5s4.15 1.25 4.5 3.5" />
    </>
  ),
  notification: (
    <>
      <path d="M12 6a4 4 0 0 0-8 0c0 4-1.75 4.25-1.75 5.5h11.5C13.75 10.25 12 10 12 6" />
      <path d="M6.75 13.75h2.5" />
    </>
  ),
  plus: <path d="M8 3v10M3 8h10" />,
  projects: <path d="M2.5 3.5h4l1 1h6v8h-11z" />,
  teams: (
    <>
      <circle cx="5.25" cy="5.5" r="1.75" />
      <circle cx="11.25" cy="6.25" r="1.5" />
      <path d="M1.75 12.5c.3-2 1.55-3 3.5-3 2 0 3.2 1 3.5 3M9.25 9.75c1.8-.45 3.9.3 4.5 2.25" />
    </>
  ),
  invitation: (
    <>
      <path d="M2.5 4.5h11v7h-6l-3 2v-2h-2z" />
      <path d="M5 7h6M8 5v4" />
    </>
  ),
  recovery: (
    <>
      <circle cx="5.5" cy="8" r="2.5" />
      <path d="M8 8h5.5M11.5 8v2M13.5 8v1" />
    </>
  ),
  mfa: (
    <>
      <path d="M8 1.75 3 3.8v3.7c0 3.15 1.95 5.35 5 6.75 3.05-1.4 5-3.6 5-6.75V3.8Z" />
      <path d="m5.75 8 1.4 1.4L10.5 6" />
    </>
  ),
  oidc: (
    <>
      <circle cx="5" cy="8" r="2.25" />
      <circle cx="11" cy="8" r="2.25" />
      <path d="M7.25 8h1.5M13.25 8h1.25" />
    </>
  ),
  help: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M6.4 6.3a1.65 1.65 0 1 1 2.35 1.5c-.5.24-.75.6-.75 1.1v.3M8 11.1v.1" />
    </>
  ),
  git: (
    <>
      <circle cx="4" cy="4" r="1.5" />
      <circle cx="4" cy="12" r="1.5" />
      <circle cx="12" cy="4" r="1.5" />
      <path d="M5.5 4h5M4 5.5v5M10.5 4c0 5-6.5 2.5-6.5 6.5" />
    </>
  ),
  registry: (
    <>
      <path d="m8 1.75 5.5 3.1v6.3L8 14.25l-5.5-3.1v-6.3z" />
      <path d="m2.8 4.7 5.2 3 5.2-3M8 7.7v6.1" />
    </>
  ),
  smtp: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="m3 5 5 3.5L13 5M11 11.5l1.25 1.25L15 10" />
    </>
  ),
  operations: (
    <>
      <path d="M2 8h2.25l1.4-3.5L8.2 12l1.65-4h4.15" />
    </>
  ),
  email: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="m3 5 5 3.5L13 5" />
    </>
  ),
  maintenance: (
    <>
      <path d="M9.5 3a3.2 3.2 0 0 0 3.75 4.5L8 12.75a2 2 0 1 1-2.75-2.75l5.25-5.25A3.2 3.2 0 0 0 9.5 3Z" />
    </>
  ),
  backup: (
    <>
      <path d="M3 5.5h10v8H3zM4.5 2.5h7v3h-7z" />
      <path d="M6 9h4M8 7v4" />
    </>
  ),
  audit: (
    <>
      <path d="M4 2.5h8v11H4zM6.5 5.5h3M6.5 8h3M6.5 10.5h2" />
    </>
  ),
  updates: (
    <>
      <path d="M13 5V2.5l-2 2A5 5 0 1 0 12.5 11" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3.25 3.25" />
    </>
  ),
  close: <path d="m4 4 8 8M12 4l-8 8" />,
  menu: <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />,
  settings: (
    <>
      <circle cx="8" cy="8" r="2" />
      <path d="M8 2.5v1.25M8 12.25v1.25M13.5 8h-1.25M3.75 8H2.5M11.9 4.1l-.9.9M5 11l-.9.9M11.9 11.9 11 11M5 5l-.9-.9" />
    </>
  )
};

export function AppIcon({ className = "size-4 shrink-0", name }: Readonly<{ className?: string; name: AppIconName }>) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.3"
      viewBox="0 0 16 16"
    >
      {ICON_PATHS[name]}
    </svg>
  );
}
