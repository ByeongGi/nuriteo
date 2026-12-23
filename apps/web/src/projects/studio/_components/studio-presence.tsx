"use client";

import { Badge } from "#src/components/ui/badge.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { Button } from "#src/components/ui/button.tsx";
import {
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverRoot,
  PopoverTitle,
  PopoverTrigger
} from "#src/components/ui/popover.tsx";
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
  const p = useMessages().studioFeatures.presence;
  if (!snapshot) return null;
  if (snapshot.status === "ended") {
    return (
      <Badge size="sm" tone="warning" title={p.reconnectHint}>
        {snapshot.endedReason === "session" ? p.endedSession : p.endedForbidden}
      </Badge>
    );
  }
  if (snapshot.status !== "live") {
    return snapshot.connectionId === undefined ? null : (
      <Badge size="sm" tone="warning" title={p.reconnectingHint}>
        {p.reconnecting}
      </Badge>
    );
  }
  const others = snapshot.members.filter((member) => member.connectionId !== snapshot.connectionId);
  const visible = others.slice(0, MAX_AVATARS);
  const label = others.length === 0 ? p.alone : formatMessage(p.together, { count: others.length });
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">
        {snapshot.notice
          ? formatMessage(p.savedAnnouncement, {
              name: snapshot.notice.by.name,
              version: snapshot.notice.projectVersion
            })
          : null}
      </span>
      {snapshot.notice ? (
        <span className="truncate text-xs text-muted-foreground max-[60rem]:hidden">
          {formatMessage(p.savedNotice, { name: snapshot.notice.by.name, version: snapshot.notice.projectVersion })}
        </span>
      ) : null}
      <PopoverRoot>
        <PopoverTrigger
          className="flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-subtle"
          aria-label={label}
          title={label}
          data-testid="studio-presence"
        >
          <span className="size-2 rounded-full bg-success" aria-hidden="true" />
          {visible.length === 0 ? (
            <span className="max-[60rem]:hidden">{p.live}</span>
          ) : (
            <span className="flex -space-x-1.5">
              {visible.map((member) => (
                <MemberAvatar key={member.connectionId} member={member} />
              ))}
            </span>
          )}
          {others.length > MAX_AVATARS ? <span>+{others.length - MAX_AVATARS}</span> : null}
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverPositioner align="end" side="bottom">
            <PopoverPopup className="w-80">
              <PopoverTitle className="m-0">{p.title}</PopoverTitle>
              <p className="m-0 mt-1 text-xs leading-relaxed text-muted-foreground">{p.description}</p>
              <ul className="m-0 mt-3 grid list-none gap-2 p-0" aria-label={p.members}>
                {snapshot.self ? (
                  <MemberRow
                    canEdit={snapshot.canEdit === true}
                    name={formatMessage(p.self, { name: snapshot.self.name })}
                    color={snapshot.self.color}
                    path={null}
                  />
                ) : null}
                {others.map((member) => (
                  <MemberRow
                    key={member.connectionId}
                    canEdit={member.canEdit}
                    color={member.user.color}
                    name={member.user.name}
                    path={member.path}
                    onFollow={onFollow}
                  />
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

function MemberRow({
  canEdit,
  color,
  name,
  onFollow,
  path
}: Readonly<{
  canEdit: boolean;
  color: string;
  name: string;
  onFollow?: (path: string) => void;
  path: string | null;
}>) {
  const p = useMessages().studioFeatures.presence;
  return (
    <li className="flex items-center gap-2 text-sm">
      <span
        className="grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold text-white"
        style={{ backgroundColor: safeColor(color) }}
        aria-hidden="true"
      >
        {initial(name)}
      </span>
      <span className="grid min-w-0 flex-1">
        <span className="truncate font-medium">{name}</span>
        <span className="truncate text-xs text-muted-foreground">
          {path ?? p.noFile}
          {canEdit ? "" : p.readOnly}
        </span>
      </span>
      {onFollow && path ? (
        <Button
          size="sm"
          variant="ghost"
          type="button"
          onClick={() => onFollow(path)}
          aria-label={formatMessage(p.followLabel, { name, path })}
        >
          {p.follow}
        </Button>
      ) : null}
    </li>
  );
}

function initial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? "?";
}

function safeColor(color: string): string {
  return HEX_COLOR.test(color) ? color : "var(--n-color-fg-muted)";
}
