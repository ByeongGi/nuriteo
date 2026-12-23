"use client";

import type { ActivationInvitation, ActivationInvitationCollection } from "@nuriteo/api-client";
import Link from "next/link";

import { AdminNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { CopyableValue } from "@/app/(admin)/admin/_components/copyable-value.tsx";
import {
  useActivationInvitations,
  useNewActivationInvitation
} from "@/app/(admin)/admin/access/invitations/_hooks/use-activation-invitations.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

const listHref = "/admin/access/invitations";

const EXPIRATION_SECONDS = ["86400", "604800", "1209600", "2592000"] as const;

const STATUS_TONES: Record<ActivationInvitation["status"], "neutral" | "success" | "warning"> = {
  pending: "warning",
  accepted: "success",
  expired: "neutral",
  revoked: "neutral",
  superseded: "neutral"
};

const STATUSES = ["pending", "accepted", "expired", "revoked", "superseded"] as const;

type InvitationScreen = ReturnType<typeof useActivationInvitations>;

export function ActivationInvitations({ initial }: { readonly initial: ActivationInvitationCollection }) {
  const copy = useMessages().admin.invitations;
  const screen = useActivationInvitations(initial);
  const { invitations, mutation, revokeTarget } = screen;
  const createLink = (
    <Link className={buttonVariants({ variant: "primary" })} href={`${listHref}/new`}>
      {copy.invite}
    </Link>
  );

  return (
    <Page>
      <PageHeader
        title={copy.title}
        description={copy.description}
        actions={invitations.length === 0 ? undefined : createLink}
      />
      {screen.oneTimeUrl === undefined ? null : (
        <Panel
          title={copy.newLink}
          description={copy.newLinkDescription}
          actions={
            <Button variant="ghost" onClick={screen.dismissOneTimeUrl}>
              {copy.close}
            </Button>
          }
        >
          <CopyableValue label={copy.link} value={screen.oneTimeUrl} />
        </Panel>
      )}
      {screen.deliveryNotice === undefined ? null : <AdminNotice tone="success">{screen.deliveryNotice}</AdminNotice>}
      {screen.error === undefined ? null : <AdminNotice tone="danger">{screen.error}</AdminNotice>}

      {invitations.length === 0 ? (
        <Panel flush>
          <EmptyState title={copy.emptyTitle} action={createLink}>
            {copy.emptyBody}
          </EmptyState>
        </Panel>
      ) : (
        <InvitationDirectory {...screen} />
      )}
      <ConfirmationDialog
        busy={mutation.isPending}
        cancelLabel={copy.back}
        confirmLabel={mutation.isPending ? copy.revoking : copy.revoke}
        description={formatMessage(copy.revokeDescription, { email: revokeTarget?.email ?? "" })}
        open={revokeTarget !== undefined}
        title={copy.revokeTitle}
        onCancel={screen.closeRevoke}
        onConfirm={() => void screen.revoke()}
      />
    </Page>
  );
}

function InvitationDirectory(screen: InvitationScreen) {
  const copy = useMessages().admin.invitations;
  const statusOptions = [
    { value: "all", label: copy.allStatuses },
    ...STATUSES.map((value) => ({ value, label: copy.statuses[value] }))
  ];
  const { page, pageIndex, pageLoading, pages } = screen;
  const hasNextPage = pageIndex < pages.length - 1 || page.nextCursor !== null;
  const hasManyPages = pageIndex > 0 || hasNextPage;
  const searchLabel = hasManyPages ? copy.searchPage : copy.search;
  const nextLabel = pageLoading ? copy.loading : copy.next;
  return (
    <>
      <div className="flex flex-wrap gap-3" role="search" aria-label={copy.searchLabel}>
        <SearchField
          className="min-w-0 flex-1 basis-64"
          label={searchLabel}
          placeholder={searchLabel}
          value={screen.query}
          onChange={screen.onQueryChange}
        />
        <SelectField
          className="w-40 max-[40rem]:w-full"
          label={copy.statusLabel}
          labelHidden
          options={statusOptions}
          value={screen.statusFilter}
          onValueChange={(nextValue) => screen.setStatusFilter(nextValue as "all" | ActivationInvitation["status"])}
        />
      </div>
      <Panel
        flush
        footer={
          hasManyPages ? (
            <>
              <span>{formatMessage(copy.page, { page: pageIndex + 1 })}</span>
              <nav className="flex gap-2" aria-label={copy.pages}>
                <Button disabled={pageIndex === 0 || pageLoading} onClick={screen.previousPage}>
                  {copy.previous}
                </Button>
                <Button disabled={!hasNextPage || pageLoading} onClick={() => void screen.nextPage()}>
                  {nextLabel}
                </Button>
              </nav>
            </>
          ) : undefined
        }
      >
        <InvitationRows {...screen} noMatchHint={hasManyPages ? copy.pageOnlyHint : copy.changeFilters} />
      </Panel>
    </>
  );
}

function InvitationRows({
  clearFilters,
  mutation,
  noMatchHint,
  openRevoke,
  reissue,
  visibleInvitations
}: InvitationScreen & { readonly noMatchHint: string }) {
  const copy = useMessages().admin.invitations;
  if (visibleInvitations.length === 0) {
    return (
      <EmptyState title={copy.noMatch} action={<Button onClick={clearFilters}>{copy.clearFilters}</Button>}>
        {noMatchHint}
      </EmptyState>
    );
  }
  return (
    <ul className="m-0 list-none divide-y divide-border p-0" aria-label={copy.history}>
      {visibleInvitations.map((invitation) => (
        <InvitationRow
          busy={mutation.isPending}
          invitation={invitation}
          key={invitation.id}
          onReissue={() => void reissue(invitation.id)}
          onRevoke={() => openRevoke(invitation)}
        />
      ))}
    </ul>
  );
}

function InvitationRow({
  busy,
  invitation,
  onReissue,
  onRevoke
}: {
  readonly busy: boolean;
  readonly invitation: ActivationInvitation;
  readonly onReissue: () => void;
  readonly onRevoke: () => void;
}) {
  const t = useMessages();
  const copy = t.admin.invitations;
  const tone = STATUS_TONES[invitation.status];
  const pending = invitation.status === "pending";
  return (
    <li className="flex min-h-18 flex-wrap items-center justify-between gap-3 px-5 py-3 max-[48rem]:px-4">
      <div className="grid min-w-0 gap-1">
        <span className="flex flex-wrap items-center gap-2 text-sm font-semibold [overflow-wrap:anywhere]">
          {invitation.email}
          <Badge size="sm" tone={tone} variant="status">
            {copy.statuses[invitation.status]}
          </Badge>
        </span>
        {pending ? (
          <span className="text-sm text-muted-foreground">
            <time dateTime={invitation.expires_at}>
              {formatMessage(copy.validUntil, {
                time: formatExpiry(invitation.expires_at, t.admin.format.numberLocale)
              })}
            </time>
          </span>
        ) : null}
      </div>
      {pending ? (
        <div className="flex gap-2">
          <Button
            aria-label={formatMessage(copy.reissueLabel, { email: invitation.email })}
            disabled={busy}
            onClick={onReissue}
          >
            {copy.reissue}
          </Button>
          <Button
            aria-label={formatMessage(copy.revokeLabel, { email: invitation.email })}
            variant="ghost"
            disabled={busy}
            onClick={onRevoke}
          >
            {copy.revoke}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

export function NewActivationInvitation() {
  const copy = useMessages().admin.invitations;
  const invitation = useNewActivationInvitation();
  return (
    <Page>
      <PageHeader back={{ href: listHref, label: copy.title }} title={copy.invite} description={copy.newDescription} />
      <PageForm>
        {invitation.oneTimeUrl === undefined ? (
          <InvitationForm {...invitation} />
        ) : (
          <IssuedInvitation url={invitation.oneTimeUrl} onStartAnother={invitation.startAnother} />
        )}
      </PageForm>
    </Page>
  );
}

function InvitationForm({ deliveryNotice, error, issue, mutation }: ReturnType<typeof useNewActivationInvitation>) {
  const copy = useMessages().admin.invitations;
  return (
    <Panel>
      <form className="grid gap-5" onSubmit={issue} aria-busy={mutation.isPending}>
        <TextField
          label={copy.email}
          name="email"
          type="email"
          required
          maxLength={320}
          autoComplete="off"
          disabled={mutation.isPending}
        />
        <SelectField
          className="max-w-56"
          label={copy.expiration}
          description={copy.expirationDescription}
          name="expiresInSeconds"
          defaultValue="604800"
          options={EXPIRATION_SECONDS.map((value) => ({ value, label: copy.expirations[value] }))}
          required
          disabled={mutation.isPending}
        />
        {deliveryNotice === undefined ? null : <AdminNotice tone="success">{deliveryNotice}</AdminNotice>}
        {error === undefined ? null : <AdminNotice tone="danger">{error}</AdminNotice>}
        <Button
          className="justify-self-start max-[40rem]:w-full"
          type="submit"
          variant="primary"
          disabled={mutation.isPending}
        >
          {mutation.isPending ? copy.issuing : copy.issue}
        </Button>
      </form>
    </Panel>
  );
}

function IssuedInvitation({ onStartAnother, url }: { readonly onStartAnother: () => void; readonly url: string }) {
  const copy = useMessages().admin.invitations;
  return (
    <Panel title={copy.ready} description={copy.readyDescription}>
      <CopyableValue label={copy.link} value={url} />
      <div className="flex flex-wrap gap-2">
        <Button onClick={onStartAnother}>{copy.another}</Button>
        <Link className={buttonVariants({ variant: "ghost" })} href={listHref}>
          {copy.list}
        </Link>
      </div>
    </Panel>
  );
}

function formatExpiry(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" }).format(
    new Date(value)
  );
}
