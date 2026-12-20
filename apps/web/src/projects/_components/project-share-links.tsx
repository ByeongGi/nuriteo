"use client";

import type { ProjectOwner, ProjectShareLink, ProjectShareScope } from "@nuriteo/api-client";
import { useState } from "react";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField } from "@/components/ui/field.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { RadioCardGroup } from "@/components/ui/radio-group.tsx";
import { EmbedCodeDialog } from "@/embed/_components/embed-code-dialog.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { useProjectShareLinks } from "@/projects/_hooks/use-project-share-links.ts";
import {
  SHARE_EXPIRY_OPTIONS,
  shareExpiryChoice,
  shareScopeLabel,
  shareStateLabel,
  sortShareLinks
} from "@/projects/_utils/project-share-links.ts";

const dateFormatter = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });

const STATE_TONES = { active: "success", expired: "neutral", revoked: "neutral" } as const;

export function ProjectShareLinks({ initialLinks, owner, projectId }: Readonly<{
  initialLinks: readonly ProjectShareLink[];
  owner: ProjectOwner;
  projectId: string;
}>) {
  const {
    confirmRevoke,
    create,
    createdUrl,
    expiry,
    feedback,
    links,
    pending,
    revoking,
    scope,
    setExpiry,
    setRevoking,
    setScope
  } = useProjectShareLinks(owner, projectId, initialLinks);
  const scopeOptions = [
    { value: "anyone" as const, label: "링크가 있는 누구나", description: "로그인하지 않은 사람도 파일을 보고 실행할 수 있습니다." },
    ...(owner.ownerType === "organization"
      ? [{ value: "organization" as const, label: "조직 멤버만", description: "이 조직에 로그인한 멤버만 볼 수 있습니다." }]
      : [])
  ];
  const sorted = sortShareLinks(links);

  return (
    <PageForm>
      <Panel description="링크를 받은 사람은 마지막으로 저장한 파일을 읽기 전용으로 보고, 미리보기를 실행하고, 자기 워크스페이스로 복제할 수 있습니다. 편집은 할 수 없습니다." title="공유 링크 만들기">
        <form
          aria-busy={pending}
          className="grid gap-4"
          onSubmit={(event) => { event.preventDefault(); void create(); }}
        >
          <RadioCardGroup<ProjectShareScope>
            disabled={pending}
            label="공개 범위"
            name="scope"
            onValueChange={setScope}
            options={scopeOptions}
            value={scope}
          />
          <SelectField
            disabled={pending}
            label="만료"
            onValueChange={(value) => setExpiry(shareExpiryChoice(value))}
            options={SHARE_EXPIRY_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
            value={expiry}
          />
          <Button className="justify-self-start" disabled={pending} type="submit" variant="primary">{pending ? "처리하는 중…" : "공유 링크 만들기"}</Button>
        </form>
      </Panel>
      {createdUrl === undefined ? null : <CreatedShareLink key={createdUrl} url={createdUrl} />}
      {feedback === undefined ? null : <ShareFeedback error={feedback.error} text={feedback.text} />}
      <Panel flush title={`공유 링크 ${sorted.length}개`}>
        {sorted.length === 0 ? (
          <EmptyState title="공유 링크가 없습니다">링크를 만들면 여기에서 상태를 보고 폐기할 수 있습니다.</EmptyState>
        ) : (
          <RowList label="공유 링크">
            {sorted.map((link) => (
              <ShareLinkRow key={link.id} link={link} onRevoke={setRevoking} pending={pending} />
            ))}
          </RowList>
        )}
      </Panel>
      <ConfirmationDialog
        busy={pending}
        confirmLabel="폐기"
        description="폐기하면 이 링크로 열려 있던 화면도 다음 요청부터 바로 막힙니다. 되돌릴 수 없습니다."
        onCancel={() => setRevoking(undefined)}
        onConfirm={() => void confirmRevoke()}
        open={revoking !== undefined}
        title="공유 링크를 폐기할까요?"
      />
    </PageForm>
  );
}

function shareLinkMeta(link: ProjectShareLink): string {
  const parts = [`${dateFormatter.format(new Date(link.createdAt))} 생성`];
  if (link.createdByDisplayName !== null) parts.push(link.createdByDisplayName);
  if (link.revokedAt !== null) parts.push(`${dateFormatter.format(new Date(link.revokedAt))} 폐기`);
  else if (link.expiresAt !== null) parts.push(`${dateFormatter.format(new Date(link.expiresAt))} 만료`);
  else parts.push("만료 없음");
  if (link.lastAccessedAt !== null) parts.push(`최근 열람 ${dateFormatter.format(new Date(link.lastAccessedAt))}`);
  return parts.join(" · ");
}

type CopyResult = "copied" | "failed" | "idle";

const COPY_MESSAGE: Record<CopyResult, string> = {
  copied: "복사했습니다. 보여 줄 사람에게 직접 전달하세요.",
  failed: "복사하지 못했습니다. 링크를 선택해 직접 복사하세요.",
  idle: ""
};

/** The server keeps only a hash of the token, so this URL is shown exactly once. */
function CreatedShareLink({ url }: Readonly<{ url: string }>) {
  const [copyResult, setCopyResult] = useState<CopyResult>("idle");
  const token = shareToken(url);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyResult("copied");
    } catch {
      setCopyResult("failed");
    }
  }

  return (
    <div aria-live="polite">
      <Panel description="이 링크는 지금 한 번만 보여 드립니다. 화면을 떠나면 다시 볼 수 없으니 지금 복사하세요. 잃어버렸다면 폐기하고 새로 만드세요." title="공유 링크를 만들었습니다">
        <output className="select-all break-all rounded-md bg-subtle p-3 font-mono text-sm">{url}</output>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => void copy()}>링크 복사</Button>
          {token === undefined ? null : <EmbedCodeDialog audience="share" source={{ share: token }} title="공유된 프로젝트" triggerLabel="임베드 코드" />}
          <span className="text-sm text-muted-foreground" role="status">{COPY_MESSAGE[copyResult]}</span>
        </div>
      </Panel>
    </div>
  );
}

/** The token at the end of a /share/<token> URL. */
function shareToken(url: string): string | undefined {
  try {
    const match = /^\/share\/([^/]+)$/u.exec(new URL(url, "http://localhost").pathname);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function ShareFeedback({ error, text }: Readonly<{ error: boolean; text: string }>) {
  return <Feedback tone={error ? "error" : "success"}>{text}</Feedback>;
}

function ShareLinkRow({ link, onRevoke, pending }: Readonly<{
  link: ProjectShareLink;
  onRevoke: (link: ProjectShareLink) => void;
  pending: boolean;
}>) {
  const revoke = link.state === "active"
    ? <Button disabled={pending} onClick={() => onRevoke(link)} variant="ghost">폐기</Button>
    : undefined;
  return (
    <Row
      badges={<Badge size="sm" tone={STATE_TONES[link.state]}>{shareStateLabel(link.state)}</Badge>}
      end={revoke}
      meta={shareLinkMeta(link)}
      name={shareScopeLabel(link.scope)}
    />
  );
}
