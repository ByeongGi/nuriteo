"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

import { AccountMenu } from "#src/app/_components/account-menu.tsx";
import { AppIcon } from "#src/app/_components/app-icon.tsx";
import { appNavigationStyles } from "#src/app/_components/app-navigation.tsx";
import { WorkspaceSwitcher } from "#src/app/_components/workspace-switcher.tsx";
import { CollapsibleContent, CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from "#src/components/ui/collapsible.tsx";
import { LoadingShell } from "#src/components/ui/loading-shell.tsx";
import { Page } from "#src/components/ui/page.tsx";
import type { ThemeMode } from "#src/lib/theme.ts";

const appShellStyles = tv({
  slots: {
    root: "grid min-h-screen grid-cols-[16rem_minmax(0,1fr)] max-[48rem]:block",
    sidebar: "sticky top-0 z-[var(--n-z-sticky)] flex h-screen min-w-0 flex-col gap-4 border-r border-border bg-sidebar p-3 max-[48rem]:hidden",
    brand: "flex min-h-9 items-center gap-2.5 rounded-md px-2 text-sm font-semibold text-foreground no-underline",
    brandMark: "grid size-7 shrink-0 place-items-center rounded-md bg-primary text-sm font-bold text-on-primary",
    brandArea: "rounded-full bg-active px-2 py-0.5 text-xs font-medium text-muted-foreground",
    navigation: "min-h-0 flex-1 overflow-y-auto",
    footer: "grid gap-0.5 border-t border-border pt-3",
    content: "min-w-0 bg-background",
    maintenance: "flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/30 bg-warning-subtle px-8 py-3 text-sm text-warning max-[48rem]:px-4",
    mobileHeader: "sticky top-0 z-[var(--n-z-sticky)] hidden min-h-14 items-center justify-between border-b border-border bg-sidebar px-4 max-[48rem]:flex",
    mobileMenu: "rounded-none border-0 bg-transparent",
    mobileTrigger: "min-h-11 w-auto border border-border bg-surface px-4",
    mobilePanel: "fixed inset-x-0 top-14 flex h-[calc(100dvh-3.5rem)] flex-col gap-4 overflow-y-auto border-0 bg-sidebar p-4",
    placeholder: "block animate-pulse rounded-md bg-active motion-reduce:animate-none"
  }
});

interface AppShellProps {
  readonly area: "admin" | "home" | "workspace";
  readonly children: ReactNode;
  readonly displayName: string;
  readonly email: string;
  readonly isInstanceAdmin: boolean;
  readonly maintenanceReadOnly?: boolean | undefined;
  readonly navigation: ReactNode;
  readonly themeMode: ThemeMode;
  readonly unreadCount: number;
  readonly workspace?: Workspace | undefined;
  readonly workspaces: readonly Workspace[];
}

export function AppShell(props: AppShellProps) {
  const styles = appShellStyles();
  const pathname = usePathname();

  return (
    <div className={styles.root()} data-slot="app-shell">
      <aside className={styles.sidebar()}>
        <ShellBrand area={props.area} />
        <ShellMenu {...props} />
      </aside>

      <header className={styles.mobileHeader()}>
        <ShellBrand area={props.area} />
        <CollapsibleRoot className={styles.mobileMenu()} key={pathname}>
          <CollapsibleTrigger className={styles.mobileTrigger()}>메뉴</CollapsibleTrigger>
          <CollapsiblePanel>
            <CollapsibleContent className={styles.mobilePanel()}><ShellMenu {...props} /></CollapsibleContent>
          </CollapsiblePanel>
        </CollapsibleRoot>
      </header>

      <div className={styles.content()}>
        {props.maintenanceReadOnly ? (
          <aside className={styles.maintenance()} role="status">
            <strong>점검 중</strong>
            <span>관리 작업이 끝날 때까지 프로젝트는 읽기 전용입니다.</span>
          </aside>
        ) : null}
        {props.children}
      </div>
    </div>
  );
}

function ShellBrand({ area }: Readonly<{ area: AppShellProps["area"] }>) {
  const styles = appShellStyles();
  return (
    <Link aria-label={area === "admin" ? "NURITEO 관리자 홈" : "NURITEO 홈"} className={styles.brand()} href={area === "admin" ? "/admin/operations" : "/workspaces"}>
      <span aria-hidden="true" className={styles.brandMark()}>N</span>
      <span>NURITEO</span>
      {area === "admin" ? <span className={styles.brandArea()}>관리자</span> : null}
    </Link>
  );
}

function ShellMenu({ area, displayName, email, isInstanceAdmin, navigation, themeMode, unreadCount, workspace, workspaces }: AppShellProps) {
  const styles = appShellStyles();
  const links = appNavigationStyles();
  const pathname = usePathname();
  const unreadLabel = unreadCount > 99 ? "99+" : String(unreadCount);

  return (
    <>
      {area === "admin" ? null : <WorkspaceSwitcher current={workspace} workspaces={workspaces} />}
      <div className={styles.navigation()}>{navigation}</div>
      <div className={styles.footer()}>
        <Link aria-current={pathname === "/notifications" ? "page" : undefined} className={links.link()} href="/notifications">
          <AppIcon className={links.icon()} name="notification" />
          <span className={links.text()}>알림</span>
          {unreadCount > 0 ? <span aria-label={`읽지 않은 알림 ${unreadCount}개`} className={links.badge()}>{unreadLabel}</span> : null}
        </Link>
        {area === "admin" ? (
          <Link className={links.link()} href="/workspaces">
            <AppIcon className={links.icon()} name="home" /><span className={links.text()}>워크스페이스로 돌아가기</span>
          </Link>
        ) : null}
        {area !== "admin" && isInstanceAdmin ? (
          <Link className={links.link()} href="/admin/operations">
            <AppIcon className={links.icon()} name="admin" /><span className={links.text()}>관리자 콘솔</span>
          </Link>
        ) : null}
        <AccountMenu displayName={displayName} email={email} themeMode={themeMode} />
      </div>
    </>
  );
}

export function AppShellLoading({ label }: Readonly<{ label: string }>) {
  const styles = appShellStyles();
  return (
    <div aria-busy="true" className={styles.root()}>
      <aside aria-hidden="true" className={styles.sidebar()}>
        <span className={styles.placeholder({ className: "h-9" })} />
        <span className={styles.placeholder({ className: "h-12" })} />
        <span className={styles.placeholder({ className: "h-40" })} />
      </aside>
      <div className={styles.content()}>
        <Page><LoadingShell label={label} /></Page>
      </div>
    </div>
  );
}
