"use client";

import type { AccessToken, AccessTokenTarget, IssuedAccessToken } from "@nuriteo/api-client";
import type { ReactNode } from "react";

import { tokenConsoleStyles } from "@/app/(authenticated)/account/tokens/_components/token-console.styles.ts";
import { TokenIssueForm } from "@/app/(authenticated)/account/tokens/_components/token-issue-form.tsx";
import { useAccessTokenConsole } from "@/app/(authenticated)/account/tokens/_hooks/use-token-console.ts";
import { accessTokenScopePresets } from "@/app/(authenticated)/account/tokens/_schema/access-token.ts";
import { SystemStateFeedback } from "@/app/_components/system-state-message.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { SegmentedControl } from "@/components/ui/segmented-control.tsx";
import { formatMessage } from "@/i18n/format.ts";
import { useLocale, useMessages } from "@/i18n/i18n-provider.tsx";
import type { Locale } from "@/i18n/locale.ts";
import type { Messages } from "@/i18n/messages/index.ts";
import { dateFormatFor } from "@/lib/relative-time.ts";

export interface AccessTokenConsoleProps {
  /** The surrounding screen already names the tab. */
  readonly embedded?: boolean;
  readonly initialTokens: readonly AccessToken[];
  readonly target: AccessTokenTarget;
}

type TokenConsole = ReturnType<typeof useAccessTokenConsole>;
type TokenMessages = Messages["accountPages"]["tokens"];

export function AccessTokenConsole({ embedded = false, initialTokens, target }: AccessTokenConsoleProps) {
  const m = useMessages().accountPages.tokens;
  const tokenConsole = useAccessTokenConsole(initialTokens, target);
  const { feedback, isIssuing, isPending, issued, pendingAction } = tokenConsole;
  const message = <SystemStateFeedback feedback={feedback} />;
  const isRotate = pendingAction?.action === "rotate";
  const dialog = isRotate ? m.rotate : m.revoke;

  return (
    <>
      {embedded ? null : <SectionHeader title={m.sectionTitle} description={m.sectionDescription} />}
      {issued === undefined ? null : (
        <IssuedToken
          issued={issued}
          key={issued.token.id}
          message={message}
          onCopy={() => void tokenConsole.copyIssued()}
          onDismiss={tokenConsole.dismissIssued}
        />
      )}
      {isIssuing || issued !== undefined ? null : message}
      {isIssuing ? (
        <TokenIssueForm
          feedback={message}
          pending={isPending}
          onCancel={tokenConsole.cancelIssuing}
          onSubmit={tokenConsole.issue}
        />
      ) : (
        <TokenList tokenConsole={tokenConsole} />
      )}
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={isPending ? m.processing : dialog.confirmLabel}
        description={formatMessage(dialog.description, { name: pendingAction?.token.name ?? "" })}
        open={pendingAction !== undefined}
        title={dialog.title}
        tone={isRotate ? "primary" : "danger"}
        onCancel={() => tokenConsole.setPendingAction(undefined)}
        onConfirm={tokenConsole.confirmPendingAction}
      />
    </>
  );
}

function IssuedToken({
  issued,
  message,
  onCopy,
  onDismiss
}: Readonly<{
  issued: IssuedAccessToken;
  message: ReactNode;
  onCopy: () => void;
  onDismiss: () => void;
}>) {
  const m = useMessages().accountPages.tokens;
  const styles = tokenConsoleStyles();
  return (
    <section
      className={styles.secret()}
      aria-labelledby="issued-token-title"
      aria-describedby="issued-token-description"
      ref={focusWhenShown}
      tabIndex={-1}
    >
      <div className={styles.secretHeading()}>
        <h2 className={styles.secretTitle()} id="issued-token-title">
          {m.issuedTitle}
        </h2>
        <p className={styles.secretDescription()} id="issued-token-description">
          {formatMessage(m.issuedLead, { name: issued.token.name })} <strong>{m.issuedOnce}</strong> {m.issuedAfter}
        </p>
      </div>
      <code className={styles.secretCode()}>{issued.plaintext}</code>
      {message}
      <div className={styles.actions()}>
        <Button variant="primary" onClick={onCopy}>
          {m.copy}
        </Button>
        <Button onClick={onDismiss}>{m.dismiss}</Button>
      </div>
    </section>
  );
}

function focusWhenShown(element: HTMLElement | null) {
  element?.focus();
}

function TokenList({ tokenConsole }: Readonly<{ tokenConsole: TokenConsole }>) {
  const m = useMessages().accountPages.tokens;
  const styles = tokenConsoleStyles();
  const {
    activeTokens,
    isFiltering,
    isPending,
    issued,
    openIssuing,
    query,
    setPendingAction,
    setQuery,
    setStatusFilter,
    showFilters,
    statusFilter,
    tokens,
    visibleTokens
  } = tokenConsole;

  if (tokens.length === 0) {
    return (
      <Panel flush>
        <EmptyState
          title={m.emptyTitle}
          action={
            <Button variant="primary" onClick={openIssuing}>
              {m.newToken}
            </Button>
          }
        >
          {m.emptyBody}
        </EmptyState>
      </Panel>
    );
  }

  return (
    <Panel
      flush
      title={m.listTitle}
      description={m.listDescription}
      actions={
        issued === undefined ? (
          <Button variant="primary" onClick={openIssuing}>
            {m.newToken}
          </Button>
        ) : undefined
      }
    >
      {showFilters ? (
        <div className={styles.toolbar()} role="group" aria-label={m.findLabel}>
          <SearchField
            label={m.searchLabel}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={m.searchPlaceholder}
          />
          <SegmentedControl
            aria-label={m.statusLabel}
            value={statusFilter}
            onValueChange={setStatusFilter}
            options={[
              { value: "all", label: formatMessage(m.filterAll, { count: tokens.length }) },
              { value: "active", label: formatMessage(m.filterActive, { count: activeTokens.length }) },
              { value: "expired", label: m.expired },
              { value: "revoked", label: m.revoked }
            ]}
          />
        </div>
      ) : null}
      {visibleTokens.length === 0 ? (
        <EmptyState
          title={m.noMatchTitle}
          action={<Button onClick={tokenConsole.clearFilters}>{m.clearFilters}</Button>}
        >
          {m.noMatchBody}
        </EmptyState>
      ) : (
        <ul className={styles.list()} aria-busy={isFiltering}>
          {visibleTokens.map((token) => (
            <TokenRow disabled={isPending} key={token.id} onAction={setPendingAction} token={token} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function TokenRow({
  disabled,
  onAction,
  token
}: Readonly<{
  disabled: boolean;
  onAction: TokenConsole["setPendingAction"];
  token: AccessToken;
}>) {
  const m = useMessages().accountPages.tokens;
  const locale = useLocale();
  const styles = tokenConsoleStyles();
  const lastUsed =
    token.lastUsedAt === null ? m.neverUsed : formatMessage(m.lastUsed, { date: formatDate(token.lastUsedAt, locale) });
  return (
    <li className={styles.item()}>
      <div className={styles.itemCopy()}>
        <div className={styles.itemHeading()}>
          <strong className={styles.itemTitle()}>{token.name}</strong>
          <TokenStatus status={token.status} />
        </div>
        <span className={styles.itemMeta()}>
          {describeScopes(token.scopes, m)} · {describeExpiry(token, m, locale)}
        </span>
        <span className={styles.itemMeta()}>
          <code>{token.prefix}…</code> · {lastUsed}
        </span>
      </div>
      {token.status === "active" ? (
        <div className={styles.actions()}>
          <Button
            aria-label={formatMessage(m.rotateAria, { name: token.name })}
            disabled={disabled}
            onClick={() => onAction({ action: "rotate", token })}
          >
            {m.rotateButton}
          </Button>
          <Button
            aria-label={formatMessage(m.revokeAria, { name: token.name })}
            disabled={disabled}
            onClick={() => onAction({ action: "revoke", token })}
          >
            {m.revokeButton}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function TokenStatus({ status }: Readonly<{ status: AccessToken["status"] }>) {
  const m = useMessages().accountPages.tokens;
  if (status === "revoked") return <Badge size="sm">{m.revoked}</Badge>;
  if (status === "expired")
    return (
      <Badge size="sm" tone="warning" variant="status">
        {m.expired}
      </Badge>
    );
  return (
    <Badge size="sm" tone="success" variant="status">
      {m.active}
    </Badge>
  );
}

function describeScopes(scopes: AccessToken["scopes"], m: TokenMessages): string {
  if (scopes.length === 0) return m.noScopes;
  for (const [preset, presetScopes] of Object.entries(accessTokenScopePresets)) {
    if (presetScopes.length === scopes.length && presetScopes.every((scope) => scopes.includes(scope))) {
      return m.presetScopes[preset as keyof typeof accessTokenScopePresets];
    }
  }
  return scopes.map((scope) => m.scopes[scope]).join(", ");
}

function describeExpiry({ expiresAt, revokedAt }: AccessToken, m: TokenMessages, locale: Locale): string {
  return revokedAt === null
    ? formatMessage(m.expiresOn, { date: formatDate(expiresAt, locale) })
    : formatMessage(m.revokedOn, { date: formatDate(revokedAt, locale) });
}

function formatDate(value: string, locale: Locale) {
  return dateFormatFor(locale, { dateStyle: "long" }).format(new Date(value));
}
