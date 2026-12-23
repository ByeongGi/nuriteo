"use client";

import Link from "next/link";
import { tv } from "tailwind-variants";

import { useLogoutButton } from "@/app/(authenticated)/_hooks/use-logout-button.ts";
import { AppIcon } from "#src/app/_components/app-icon.tsx";
import { ThemeMenuGroup } from "#src/components/theme-selector.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import {
  MenuItem,
  MenuLinkItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuSeparator,
  MenuTrigger
} from "#src/components/ui/menu.tsx";
import type { ThemeMode } from "#src/lib/theme.ts";

const accountMenuStyles = tv({
  slots: {
    trigger:
      "flex min-h-12 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left transition-colors hover:bg-hover data-[popup-open]:bg-hover",
    avatar:
      "grid size-8 shrink-0 place-items-center rounded-full bg-selected text-xs font-semibold text-accent-foreground",
    copy: "grid min-w-0 flex-1",
    name: "truncate text-sm font-medium text-foreground",
    email: "truncate text-xs text-subtle-foreground",
    popup: "w-[max(var(--anchor-width),15rem)]",
    item: "no-underline",
    error: "m-0 px-2.5 py-2 text-sm text-danger"
  }
});

export function AccountMenu({
  displayName,
  email,
  themeMode
}: Readonly<{
  displayName: string;
  email: string;
  themeMode: ThemeMode;
}>) {
  const styles = accountMenuStyles();
  const t = useMessages();
  const { error, isPending, logout } = useLogoutButton();

  return (
    <MenuRoot>
      <MenuTrigger
        aria-label={formatMessage(t.accountMenu.triggerLabel, { email, name: displayName })}
        className={styles.trigger()}
      >
        <span aria-hidden="true" className={styles.avatar()}>
          {Array.from(displayName.trim())[0]?.toUpperCase() ?? "N"}
        </span>
        <span className={styles.copy()}>
          <span className={styles.name()}>{displayName}</span>
          <span className={styles.email()}>{email}</span>
        </span>
        <AppIcon name="chevrons" />
      </MenuTrigger>
      <MenuPortal>
        <MenuPositioner align="start" side="top">
          <MenuPopup className={styles.popup()}>
            <MenuLinkItem className={styles.item()} closeOnClick render={<Link href="/account/security" />}>
              <AppIcon name="account" />
              <span>{t.accountMenu.accountSettings}</span>
            </MenuLinkItem>
            <MenuLinkItem className={styles.item()} closeOnClick render={<Link href="/help" />}>
              <AppIcon name="help" />
              <span>{t.shell.help}</span>
            </MenuLinkItem>
            <MenuSeparator />
            <ThemeMenuGroup initialMode={themeMode} />
            <MenuSeparator />
            <MenuItem closeOnClick={false} disabled={isPending} onClick={() => void logout()}>
              <AppIcon name="exit" />
              <span>{isPending ? t.accountMenu.signingOut : t.accountMenu.signOut}</span>
            </MenuItem>
            {error ? (
              <p className={styles.error()} role="alert">
                {error}
              </p>
            ) : null}
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
}
