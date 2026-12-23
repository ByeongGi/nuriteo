"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";
import { tv } from "tailwind-variants";

import { AppIcon } from "#src/app/_components/app-icon.tsx";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuLinkItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuSeparator,
  MenuTrigger
} from "#src/components/ui/menu.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { workspaceOwnerLabel } from "#src/lib/workspace-selection.ts";

const workspaceSwitcherStyles = tv({
  slots: {
    trigger:
      "flex min-h-12 w-full min-w-0 items-center gap-2.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-left transition-colors hover:bg-hover data-[popup-open]:bg-hover",
    mark: "grid size-7 shrink-0 place-items-center rounded-md bg-selected text-xs font-semibold text-accent-foreground",
    copy: "grid min-w-0 flex-1",
    name: "truncate text-sm font-semibold text-foreground",
    kind: "truncate text-xs text-subtle-foreground",
    popup: "w-[max(var(--anchor-width),16rem)]",
    list: "max-h-72 overflow-y-auto",
    item: "min-h-10 no-underline",
    itemName: "truncate",
    itemKind: "text-xs text-subtle-foreground"
  }
});

export function WorkspaceSwitcher({
  current,
  workspaces
}: Readonly<{
  current?: Workspace | undefined;
  workspaces: readonly Workspace[];
}>) {
  const styles = workspaceSwitcherStyles();
  const t = useMessages();
  const name = current?.displayLabel ?? t.workspaceSwitcher.choose;
  const kind =
    current === undefined
      ? formatMessage(t.workspaceSwitcher.memberOf, { count: workspaces.length })
      : formatMessage(t.workspaceSwitcher.kind, { owner: workspaceOwnerLabel(current, t) });

  return (
    <MenuRoot>
      <MenuTrigger
        aria-label={formatMessage(t.workspaceSwitcher.triggerLabel, { kind, name })}
        className={styles.trigger()}
      >
        <span aria-hidden="true" className={styles.mark()}>
          {current === undefined ? <AppIcon name="home" /> : Array.from(current.displayLabel.trim())[0]?.toUpperCase()}
        </span>
        <span className={styles.copy()}>
          <span className={styles.name()}>{name}</span>
          <span className={styles.kind()}>{kind}</span>
        </span>
        <AppIcon name="chevrons" />
      </MenuTrigger>
      <MenuPortal>
        <MenuPositioner align="start">
          <MenuPopup className={styles.popup()}>
            <MenuGroup className={styles.list()}>
              <MenuGroupLabel>{t.workspaceSwitcher.myWorkspaces}</MenuGroupLabel>
              {workspaces.map((workspace) => {
                const selected = workspace.storageScopeId === current?.storageScopeId;
                return (
                  <MenuLinkItem
                    aria-current={selected ? "true" : undefined}
                    className={styles.item()}
                    closeOnClick
                    key={workspace.storageScopeId}
                    render={<Link href={`/workspaces/${encodeURIComponent(workspace.storageScopeId)}`} />}
                  >
                    {selected ? <AppIcon name="check" /> : <span />}
                    <span className={styles.itemName()}>{workspace.displayLabel}</span>
                    <span className={styles.itemKind()}>{workspaceOwnerLabel(workspace, t)}</span>
                  </MenuLinkItem>
                );
              })}
            </MenuGroup>
            <MenuSeparator />
            <MenuLinkItem className={styles.item()} closeOnClick render={<Link href="/workspaces" />}>
              <AppIcon name="home" />
              <span>{t.workspaceSwitcher.viewAll}</span>
            </MenuLinkItem>
            <MenuLinkItem className={styles.item()} closeOnClick render={<Link href="/workspaces/new/organization" />}>
              <AppIcon name="plus" />
              <span>{t.workspaceSwitcher.createShared}</span>
            </MenuLinkItem>
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
}
