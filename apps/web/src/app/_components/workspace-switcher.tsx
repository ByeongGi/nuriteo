"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";
import { tv } from "tailwind-variants";

import { AppIcon } from "#src/app/_components/app-icon.tsx";
import { MenuGroup, MenuGroupLabel, MenuLinkItem, MenuPopup, MenuPortal, MenuPositioner, MenuRoot, MenuSeparator, MenuTrigger } from "#src/components/ui/menu.tsx";
import { workspaceOwnerLabel } from "#src/lib/workspace-selection.ts";

const workspaceSwitcherStyles = tv({
  slots: {
    trigger: "flex min-h-12 w-full min-w-0 items-center gap-2.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-left transition-colors hover:bg-hover data-[popup-open]:bg-hover",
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

export function WorkspaceSwitcher({ current, workspaces }: Readonly<{
  current?: Workspace | undefined;
  workspaces: readonly Workspace[];
}>) {
  const styles = workspaceSwitcherStyles();
  const name = current?.displayLabel ?? "워크스페이스 선택";
  const kind = current === undefined ? `${workspaces.length}개 참여 중` : `${workspaceOwnerLabel(current)} 워크스페이스`;

  return (
    <MenuRoot>
      <MenuTrigger aria-label={`워크스페이스 전환, 현재 ${current?.displayLabel ?? "선택 안 함"}`} className={styles.trigger()}>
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
              <MenuGroupLabel>내 워크스페이스</MenuGroupLabel>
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
                    <span className={styles.itemKind()}>{workspaceOwnerLabel(workspace)}</span>
                  </MenuLinkItem>
                );
              })}
            </MenuGroup>
            <MenuSeparator />
            <MenuLinkItem className={styles.item()} closeOnClick render={<Link href="/workspaces" />}>
              <AppIcon name="home" /><span>전체 워크스페이스 보기</span>
            </MenuLinkItem>
            <MenuLinkItem className={styles.item()} closeOnClick render={<Link href="/workspaces/new/organization" />}>
              <AppIcon name="plus" /><span>공유 워크스페이스 만들기</span>
            </MenuLinkItem>
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
}
