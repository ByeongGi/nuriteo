"use client";

import type { ProjectOwner, ProjectShareLink, ProjectShareScope } from "@nuriteo/api-client";
import { useState } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Locale } from "#src/i18n/locale.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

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
  shareExpiryChoice,
  shareExpiryOptions,
  shareScopeLabel,
  shareStateLabel,
  sortShareLinks
} from "@/projects/_utils/project-share-links.ts";

const DATE_LOCALES: Readonly<Record<Locale, string>> = { en: "en-US", ko: "ko-KR" };

const STATE_TONES = { active: "success", expired: "neutral", revoked: "neutral" } as const;

export function ProjectShareLinks({
  initialLinks,
  owner,
  projectId
}: Readonly<{
  initialLinks: readonly ProjectShareLink[];
  owner: ProjectOwner;
  projectId: string;
}>) {
  const t = useMessages();
  const s = t.projectPanels.shareLinks;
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
    { value: "anyone" as const, label: s.scopeAnyone, description: s.scopeAnyoneDescription },
    ...(owner.ownerType === "organization"
      ? [{ value: "organization" as const, label: s.scopeOrganization, description: s.scopeOrganizationDescription }]
      : [])
  ];
  const sorted = sortShareLinks(links);

  return (
    <PageForm>
      <Panel description={s.createDescription} title={s.createTitle}>
        <form
          aria-busy={pending}
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <RadioCardGroup<ProjectShareScope>
            disabled={pending}
            label={s.scope}
            name="scope"
            onValueChange={setScope}
            options={scopeOptions}
            value={scope}
          />
          <SelectField
            disabled={pending}
            label={s.expiry}
            onValueChange={(value) => setExpiry(shareExpiryChoice(value))}
            options={shareExpiryOptions(t)}
            value={expiry}
          />
          <Button className="justify-self-start" disabled={pending} type="submit" variant="primary">
            {pending ? s.working : s.createTitle}
          </Button>
        </form>
      </Panel>
      {createdUrl === undefined ? null : <CreatedShareLink key={createdUrl} url={createdUrl} />}
      {feedback === undefined ? null : <ShareFeedback error={feedback.error} text={feedback.text} />}
      <Panel flush title={formatMessage(s.listTitle, { count: sorted.length })}>
        {sorted.length === 0 ? (
          <EmptyState title={s.emptyTitle}>{s.emptyBody}</EmptyState>
        ) : (
          <RowList label={s.listLabel}>
            {sorted.map((link) => (
              <ShareLinkRow key={link.id} link={link} onRevoke={setRevoking} pending={pending} />
            ))}
          </RowList>
        )}
      </Panel>
      <ConfirmationDialog
        busy={pending}
        confirmLabel={s.revoke}
        description={s.revokeDescription}
        onCancel={() => setRevoking(undefined)}
        onConfirm={() => void confirmRevoke()}
        open={revoking !== undefined}
        title={s.revokeTitle}
      />
    </PageForm>
  );
}

function shareLinkMeta(link: ProjectShareLink, t: Messages, locale: Locale): string {
  const s = t.projectPanels.shareLinks;
  const dateFormatter = new Intl.DateTimeFormat(DATE_LOCALES[locale], {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Seoul"
  });
  const at = (value: string) => dateFormatter.format(new Date(value));
  const parts = [formatMessage(s.metaCreated, { time: at(link.createdAt) })];
  if (link.createdByDisplayName !== null) parts.push(link.createdByDisplayName);
  if (link.revokedAt !== null) parts.push(formatMessage(s.metaRevoked, { time: at(link.revokedAt) }));
  else if (link.expiresAt !== null) parts.push(formatMessage(s.metaExpires, { time: at(link.expiresAt) }));
  else parts.push(s.expiryNone);
  if (link.lastAccessedAt !== null) parts.push(formatMessage(s.metaLastAccessed, { time: at(link.lastAccessedAt) }));
  return parts.join(" · ");
}

type CopyResult = "copied" | "failed" | "idle";

const COPY_MESSAGE_KEYS = { copied: "copied", failed: "copyFailed" } as const;

/** The server keeps only a hash of the token, so this URL is shown exactly once. */
function CreatedShareLink({ url }: Readonly<{ url: string }>) {
  const s = useMessages().projectPanels.shareLinks;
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
      <Panel description={s.createdDescription} title={s.createdTitle}>
        <output className="select-all break-all rounded-md bg-subtle p-3 font-mono text-sm">{url}</output>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => void copy()}>{s.copy}</Button>
          {token === undefined ? null : (
            <EmbedCodeDialog
              audience="share"
              source={{ share: token }}
              title={s.embedTitle}
              triggerLabel={s.embedCode}
            />
          )}
          <span className="text-sm text-muted-foreground" role="status">
            {copyResult === "idle" ? "" : s[COPY_MESSAGE_KEYS[copyResult]]}
          </span>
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

function ShareLinkRow({
  link,
  onRevoke,
  pending
}: Readonly<{
  link: ProjectShareLink;
  onRevoke: (link: ProjectShareLink) => void;
  pending: boolean;
}>) {
  const t = useMessages();
  const locale = useLocale();
  const revoke =
    link.state === "active" ? (
      <Button disabled={pending} onClick={() => onRevoke(link)} variant="ghost">
        {t.projectPanels.shareLinks.revoke}
      </Button>
    ) : undefined;
  return (
    <Row
      badges={
        <Badge size="sm" tone={STATE_TONES[link.state]}>
          {shareStateLabel(link.state, t)}
        </Badge>
      }
      end={revoke}
      meta={shareLinkMeta(link, t, locale)}
      name={shareScopeLabel(link.scope, t)}
    />
  );
}
