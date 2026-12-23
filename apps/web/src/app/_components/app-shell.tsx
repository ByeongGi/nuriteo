"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

import { AccountMenu } from "#src/app/_components/account-menu.tsx";
import { AppIcon } from "#src/app/_components/app-icon.tsx";
import { appNavigationStyles } from "#src/app/_components/app-navigation.tsx";
import { CommandPalette, CommandPaletteTrigger } from "#src/app/_components/command-palette.tsx";
import { WorkspaceSwitcher } from "#src/app/_components/workspace-switcher.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import {
  DialogClose,
  DialogPopup,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogTrigger
} from "#src/components/ui/dialog.tsx";
import { LoadingShell } from "#src/components/ui/loading-shell.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { ThemeMode } from "#src/lib/theme.ts";

const appShellStyles = tv({
  slots: {
    root: "grid min-h-screen grid-cols-[16rem_minmax(0,1fr)] max-[48rem]:block",
    sidebar:
      "sticky top-0 z-[var(--n-z-sticky)] flex h-screen min-w-0 flex-col gap-4 border-r border-border bg-sidebar p-3 max-[48rem]:hidden",
    brand: "flex min-h-9 items-center gap-2.5 rounded-md px-2 text-sm font-semibold text-foreground no-underline",
    brandMark: "grid size-7 shrink-0 place-items-center rounded-md bg-primary text-sm font-bold text-on-primary",
    brandArea: "rounded-full bg-active px-2 py-0.5 text-xs font-medium text-muted-foreground",
    navigation: "min-h-0 flex-1 overflow-y-auto",
    footer: "grid gap-0.5 border-t border-border pt-3",
    content: "min-w-0 bg-background",
    maintenance:
      "flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/30 bg-warning-subtle px-8 py-3 text-sm text-warning max-[48rem]:px-4",
    mobileHeader:
      "sticky top-0 z-[var(--n-z-sticky)] hidden min-h-14 items-center justify-between border-b border-border bg-sidebar px-4 max-[48rem]:flex",
    mobileTrigger: "min-h-11 gap-2",
    mobileBar: "-mx-4 -mt-4 flex min-h-14 shrink-0 items-center justify-between border-b border-border px-4",
    mobilePanel:
      "fixed inset-0 z-[var(--n-z-dialog)] flex h-dvh max-w-none flex-col gap-4 overflow-y-auto rounded-none border-0 bg-sidebar p-4 min-[48.0625rem]:hidden",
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
  const t = useMessages();
  const pathname = usePathname();
  const [menuPath, setMenuPath] = useState<string>();
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);

  function openPalette() {
    setMenuPath(undefined);
    setIsPaletteOpen(true);
  }

  return (
    <div className={styles.root()} data-slot="app-shell">
      <aside className={styles.sidebar()}>
        <ShellBrand area={props.area} />
        <ShellMenu {...props} onOpenPalette={openPalette} />
      </aside>

      <header className={styles.mobileHeader()}>
        <ShellBrand area={props.area} />
        <DialogRoot open={menuPath === pathname} onOpenChange={(open) => setMenuPath(open ? pathname : undefined)}>
          <DialogTrigger className={buttonVariants({ className: styles.mobileTrigger() })}>
            <AppIcon name="menu" />
            {t.shell.menu}
          </DialogTrigger>
          <DialogPortal>
            <DialogPopup className={styles.mobilePanel()}>
              <DialogTitle className="sr-only">{t.shell.menu}</DialogTitle>
              <div className={styles.mobileBar()}>
                <ShellBrand area={props.area} />
                <DialogClose className={buttonVariants({ className: styles.mobileTrigger() })}>
                  <AppIcon name="close" />
                  {t.common.close}
                </DialogClose>
              </div>
              <ShellMenu {...props} onOpenPalette={openPalette} />
            </DialogPopup>
          </DialogPortal>
        </DialogRoot>
      </header>
      <CommandPalette
        isInstanceAdmin={props.isInstanceAdmin}
        open={isPaletteOpen}
        workspace={props.workspace}
        workspaces={props.workspaces}
        onOpenChange={setIsPaletteOpen}
      />

      <div className={styles.content()}>
        {props.maintenanceReadOnly ? (
          <aside className={styles.maintenance()} role="status">
            <strong>{t.shell.maintenanceTitle}</strong>
            <span>{t.shell.maintenanceDescription}</span>
          </aside>
        ) : null}
        {props.children}
      </div>
    </div>
  );
}

function ShellBrand({ area }: Readonly<{ area: AppShellProps["area"] }>) {
  const styles = appShellStyles();
  const t = useMessages();
  return (
    <Link className={styles.brand()} href={area === "admin" ? "/admin/operations" : "/workspaces"}>
      <span aria-hidden="true" className={styles.brandMark()}>
        N
      </span>
      <span>NURITEO</span>
      {area === "admin" ? <span className={styles.brandArea()}>{t.shell.admin}</span> : null}
      <span className="sr-only">{t.shell.home}</span>
    </Link>
  );
}

function ShellMenu({
  area,
  displayName,
  email,
  isInstanceAdmin,
  navigation,
  onOpenPalette,
  themeMode,
  unreadCount,
  workspace,
  workspaces
}: AppShellProps & { readonly onOpenPalette: () => void }) {
  const styles = appShellStyles();
  const links = appNavigationStyles();
  const t = useMessages();
  const pathname = usePathname();
  const unreadLabel = unreadCount > 99 ? "99+" : String(unreadCount);

  return (
    <>
      {area === "admin" ? null : <WorkspaceSwitcher current={workspace} workspaces={workspaces} />}
      <CommandPaletteTrigger onOpen={onOpenPalette} />
      <div className={styles.navigation()}>{navigation}</div>
      <div className={styles.footer()}>
        <Link aria-current={pathname.startsWith("/help") ? "page" : undefined} className={links.link()} href="/help">
          <AppIcon className={links.icon()} name="help" />
          <span className={links.text()}>{t.shell.help}</span>
        </Link>
        <Link
          aria-current={pathname === "/notifications" ? "page" : undefined}
          className={links.link()}
          href="/notifications"
        >
          <AppIcon className={links.icon()} name="notification" />
          <span className={links.text()}>{t.shell.notifications}</span>
          {unreadCount > 0 ? (
            <span
              aria-label={formatMessage(t.shell.unreadNotifications, { count: unreadCount })}
              className={links.badge()}
            >
              {unreadLabel}
            </span>
          ) : null}
        </Link>
        {area === "admin" ? (
          <Link className={links.link()} href="/workspaces">
            <AppIcon className={links.icon()} name="home" />
            <span className={links.text()}>{t.shell.backToWorkspaces}</span>
          </Link>
        ) : null}
        {area !== "admin" && isInstanceAdmin ? (
          <Link className={links.link()} href="/admin/operations">
            <AppIcon className={links.icon()} name="admin" />
            <span className={links.text()}>{t.shell.adminConsole}</span>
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
        <Page>
          <LoadingShell label={label} />
        </Page>
      </div>
    </div>
  );
}
