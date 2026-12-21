"use client";

import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { PopoverPopup, PopoverPortal, PopoverPositioner, PopoverRoot, PopoverTitle, PopoverTrigger } from "#src/components/ui/popover.tsx";
import type { CollaborationSnapshot } from "@/projects/studio/_utils/studio-collaboration-client.ts";
import type { CollaborationMember } from "@/projects/studio/_utils/studio-collaboration-protocol.ts";

const MAX_AVATARS = 4;
const HEX_COLOR = /^#[0-9a-f]{6}$/iu;

interface Props {
  readonly snapshot: CollaborationSnapshot | undefined;
  /** Opens the file a collaborator is looking at. */
  readonly onFollow: (path: string) => void;
}

/** Who else has this project open, and which file each person is looking at. */
export function StudioPresence({ onFollow, snapshot }: Props) {
  if (!snapshot) return null;
  if (snapshot.status === "ended") {
    return <Badge size="sm" tone="warning" title="다시 연결하려면 새로고침하세요.">{snapshot.endedReason === "session" ? "공동 편집 끊김: 다시 로그인하세요" : "공동 편집 권한 없음"}</Badge>;
  }
  if (snapshot.status !== "live") {
    return snapshot.connectionId === undefined ? null : <Badge size="sm" tone="warning" title="연결이 돌아오면 그동안 고친 내용을 합칩니다.">공동 편집 다시 연결 중…</Badge>;
  }
  const others = snapshot.members.filter((member) => member.connectionId !== snapshot.connectionId);
  const visible = others.slice(0, MAX_AVATARS);
  const label = others.length === 0 ? "공동 편집: 나만 보는 중" : `공동 편집: ${others.length}명이 함께 보는 중`;
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">{snapshot.notice ? `${snapshot.notice.by.name}님이 서버에 저장했습니다 (v${snapshot.notice.projectVersion}).` : null}</span>
      {snapshot.notice ? <span className="truncate text-xs text-muted-foreground max-[60rem]:hidden">{snapshot.notice.by.name}님이 서버에 저장함 · v{snapshot.notice.projectVersion}</span> : null}
      <PopoverRoot>
        <PopoverTrigger className="flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-subtle" aria-label={label} title={label} data-testid="studio-presence">
          <span className="size-2 rounded-full bg-success" aria-hidden="true" />
          {visible.length === 0 ? <span className="max-[60rem]:hidden">실시간</span> : (
            <span className="flex -space-x-1.5">
              {visible.map((member) => <MemberAvatar key={member.connectionId} member={member} />)}
            </span>
          )}
          {others.length > MAX_AVATARS ? <span>+{others.length - MAX_AVATARS}</span> : null}
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverPositioner align="end" side="bottom">
            <PopoverPopup className="w-80">
              <PopoverTitle className="m-0">함께 보는 사람</PopoverTitle>
              <p className="m-0 mt-1 text-xs leading-relaxed text-muted-foreground">같은 파일을 연 사람끼리 편집이 실시간으로 합쳐집니다. 터미널과 미리보기는 각자 따로 실행됩니다.</p>
              <ul className="m-0 mt-3 grid list-none gap-2 p-0" aria-label="접속자">
                {snapshot.self ? <MemberRow canEdit={snapshot.canEdit === true} name={`${snapshot.self.name} (나)`} color={snapshot.self.color} path={null} /> : null}
                {others.map((member) => (
                  <MemberRow key={member.connectionId} canEdit={member.canEdit} color={member.user.color} name={member.user.name} path={member.path} onFollow={onFollow} />
                ))}
              </ul>
            </PopoverPopup>
          </PopoverPositioner>
        </PopoverPortal>
      </PopoverRoot>
    </>
  );
}

function MemberAvatar({ member }: { readonly member: CollaborationMember }) {
  return (
    <span
      className="grid size-6 place-items-center rounded-full border-2 border-surface text-xs font-semibold text-white"
      style={{ backgroundColor: safeColor(member.user.color) }}
      aria-hidden="true"
    >
      {initial(member.user.name)}
    </span>
  );
}

function MemberRow({ canEdit, color, name, onFollow, path }: Readonly<{
  canEdit: boolean;
  color: string;
  name: string;
  onFollow?: (path: string) => void;
  path: string | null;
}>) {
  return (
    <li className="flex items-center gap-2 text-sm">
      <span className="grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold text-white" style={{ backgroundColor: safeColor(color) }} aria-hidden="true">{initial(name)}</span>
      <span className="grid min-w-0 flex-1">
        <span className="truncate font-medium">{name}</span>
        <span className="truncate text-xs text-muted-foreground">{path ?? "파일을 열지 않음"}{canEdit ? "" : " · 읽기 전용"}</span>
      </span>
      {onFollow && path ? <Button size="sm" variant="ghost" type="button" onClick={() => onFollow(path)} aria-label={`${name}님이 보는 ${path} 열기`}>따라가기</Button> : null}
    </li>
  );
}

function initial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? "?";
}

function safeColor(color: string): string {
  return HEX_COLOR.test(color) ? color : "var(--n-color-fg-muted)";
}
