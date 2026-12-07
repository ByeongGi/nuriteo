"use client";

import type { Workspace } from "@nuriteo/api-client";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState } from "react";
import { tv } from "tailwind-variants";

import { adminNavigationSections } from "@/app/(admin)/admin/_components/admin-navigation.tsx";
import { workspaceNavigationItems } from "@/app/(workspace)/_components/workspace-navigation.tsx";
import { AppIcon } from "#src/app/_components/app-icon.tsx";
import type { AppIconName } from "#src/app/_components/app-icon.tsx";
import { AutocompleteCollection, AutocompleteEmpty, AutocompleteGroup, AutocompleteGroupLabel, AutocompleteInput, AutocompleteItem, AutocompleteList, AutocompleteRoot } from "#src/components/ui/autocomplete.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { DialogBackdrop, DialogPopup, DialogPortal, DialogRoot, DialogTitle, DialogViewport } from "#src/components/ui/dialog.tsx";
import { createBrowserApiClient } from "#src/lib/api/browser-client.ts";
import { workspaceOwnerLabel } from "#src/lib/workspace-selection.ts";
import { projectStudioHref } from "@/projects/_utils/project-links.ts";
import { listProjects } from "@/services/projects/api.ts";

const MAX_WORKSPACES_TO_SEARCH = 10;

const commandPaletteStyles = tv({
  slots: {
    trigger: "min-h-9 w-full justify-start gap-2.5 px-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-hover hover:text-foreground max-[48rem]:min-h-11",
    shortcut: "ml-auto font-sans text-xs text-subtle-foreground max-[48rem]:hidden",
    viewport: "items-start pt-[12vh] max-[48rem]:p-3",
    popup: "max-w-xl overflow-hidden p-0",
    search: "flex min-h-13 items-center gap-3 border-b border-border px-4 text-muted-foreground",
    input: "h-13 text-base placeholder:text-subtle-foreground",
    list: "max-h-[min(26rem,60vh)] p-2",
    item: "min-h-10 grid-cols-[1rem_minmax(0,1fr)_auto] gap-3 text-foreground no-underline",
    detail: "truncate text-xs text-subtle-foreground",
    note: "m-0 border-t border-border px-4 py-2.5 text-xs text-muted-foreground"
  }
});

interface Destination {
  readonly detail?: string;
  readonly href: string;
  readonly icon: AppIconName;
  readonly label: string;
}

interface DestinationGroup {
  readonly items: readonly Destination[];
  readonly value: string;
}

interface CommandPaletteProps {
  readonly isInstanceAdmin: boolean;
  readonly open: boolean;
  readonly workspace?: Workspace | undefined;
  readonly workspaces: readonly Workspace[];
  readonly onOpenChange: (open: boolean) => void;
}

export function CommandPaletteTrigger({ onOpen }: Readonly<{ onOpen: () => void }>) {
  const styles = commandPaletteStyles();
  const [shortcut, setShortcut] = useState<string>();

  useEffect(() => setShortcut(/Mac|iPhone|iPad/u.test(navigator.platform) ? "⌘K" : "Ctrl K"), []);

  return (
    <Button className={styles.trigger()} type="button" variant="ghost" onClick={onOpen}>
      <AppIcon name="search" /><span>빠른 이동</span><kbd className={styles.shortcut()}>{shortcut}</kbd>
    </Button>
  );
}

export function CommandPalette({ isInstanceAdmin, onOpenChange, open, workspace, workspaces }: CommandPaletteProps) {
  const styles = commandPaletteStyles();
  const searched = [...workspaces].sort((left, right) => Number(right === workspace) - Number(left === workspace)).slice(0, MAX_WORKSPACES_TO_SEARCH);
  const projects = useQuery({
    enabled: open,
    queryFn: ({ signal }) => loadProjects(searched, signal),
    queryKey: ["command-palette", "projects", searched.map((item) => item.storageScopeId)],
    staleTime: 0
  });

  useEffect(() => {
    function toggle(event: KeyboardEvent) {
      if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      onOpenChange(!open);
    }
    window.addEventListener("keydown", toggle);
    return () => window.removeEventListener("keydown", toggle);
  }, [onOpenChange, open]);

  const groups = [
    { items: projects.data?.items ?? [], value: "프로젝트" },
    ...staticGroups(workspace, workspaces, isInstanceAdmin)
  ].filter((group) => group.items.length > 0);

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport className={styles.viewport()}>
          <DialogPopup className={styles.popup()}>
            <DialogTitle className="sr-only">빠른 이동</DialogTitle>
            <AutocompleteRoot
              autoHighlight="always"
              inline
              items={groups}
              itemToStringValue={(item: Destination) => `${item.label} ${item.detail ?? ""}`}
              open
            >
              <div className={styles.search()}>
                <AppIcon name="search" />
                <AutocompleteInput aria-label="이동할 곳 검색" className={styles.input()} placeholder="프로젝트, 워크스페이스, 메뉴 검색" />
              </div>
              <AutocompleteEmpty className="empty:hidden">일치하는 곳이 없습니다. 다른 이름으로 검색하세요.</AutocompleteEmpty>
              <AutocompleteList className={styles.list()}>
                {(group: DestinationGroup) => (
                  <AutocompleteGroup items={group.items} key={group.value}>
                    <AutocompleteGroupLabel>{group.value}</AutocompleteGroupLabel>
                    <AutocompleteCollection>
                      {(item: Destination) => (
                        <AutocompleteItem className={styles.item()} key={item.href} nativeButton={false} render={<Link href={item.href} />} value={item} onClick={() => onOpenChange(false)}>
                          <AppIcon name={item.icon} />
                          <span className="truncate">{item.label}</span>
                          <span className={styles.detail()}>{item.detail}</span>
                        </AutocompleteItem>
                      )}
                    </AutocompleteCollection>
                  </AutocompleteGroup>
                )}
              </AutocompleteList>
            </AutocompleteRoot>
            <PaletteNote failed={projects.isError || projects.data?.incomplete === true} loading={projects.isPending} />
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}

function PaletteNote({ failed, loading }: Readonly<{ failed: boolean; loading: boolean }>) {
  const styles = commandPaletteStyles();
  if (loading) return <p className={styles.note()} role="status">프로젝트를 불러오는 중…</p>;
  if (failed) return <p className={styles.note()} role="status">일부 프로젝트는 여기에 없습니다. 프로젝트 목록에서 찾아보세요.</p>;
  return <p className={styles.note({ className: "max-[48rem]:hidden" })}>↑↓로 고르고 Enter로 이동, Esc로 닫기</p>;
}

async function loadProjects(workspaces: readonly Workspace[], signal: AbortSignal): Promise<{ readonly incomplete: boolean; readonly items: readonly Destination[] }> {
  const client = createBrowserApiClient();
  const results = await Promise.allSettled(workspaces.map(async (workspace) => {
    const owner = { ownerType: workspace.ownerType, ownerId: workspace.ownerId };
    const { items, nextCursor } = (await listProjects(client, { owner, pageSize: 100, state: "active" }, { signal })).data;
    return {
      hasMore: nextCursor !== null,
      items: items.map((project): Destination => ({
        detail: workspace.displayLabel,
        href: projectStudioHref(workspace.storageScopeId, project.id),
        icon: "projects",
        label: project.name
      }))
    };
  }));
  return {
    incomplete: results.some((result) => result.status === "rejected" || result.value.hasMore),
    items: results.flatMap((result) => result.status === "fulfilled" ? result.value.items : [])
  };
}

function staticGroups(workspace: Workspace | undefined, workspaces: readonly Workspace[], isInstanceAdmin: boolean): readonly DestinationGroup[] {
  return [
    {
      items: workspace === undefined ? [] : [
        { href: `/workspaces/${encodeURIComponent(workspace.storageScopeId)}/projects/new`, icon: "plus", label: "새 프로젝트" },
        ...workspaceNavigationItems(workspace.storageScopeId, workspace.ownerType === "organization")
      ],
      value: workspace?.displayLabel ?? "현재 워크스페이스"
    },
    {
      items: workspaces.filter((item) => item !== workspace).map((item) => ({
        detail: workspaceOwnerLabel(item),
        href: `/workspaces/${encodeURIComponent(item.storageScopeId)}`,
        icon: "home",
        label: item.displayLabel
      })),
      value: "워크스페이스"
    },
    {
      items: [
        { href: "/account/security", icon: "mfa", label: "보안과 2단계 인증" },
        { href: "/account/identities", icon: "oidc", label: "연결된 로그인" },
        { href: "/account/tokens", icon: "recovery", label: "개인 토큰" },
        { href: "/account/notifications", icon: "email", label: "알림 설정" },
        { href: "/notifications", icon: "notification", label: "알림" }
      ],
      value: "내 계정"
    },
    {
      items: isInstanceAdmin ? adminNavigationSections.flatMap((section) => section.items.map((item) => ({ ...item, detail: "관리자" }))) : [],
      value: "관리자 콘솔"
    }
  ];
}
