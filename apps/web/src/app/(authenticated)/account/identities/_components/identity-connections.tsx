"use client";

import type { OidcIdentity } from "@nuriteo/api-client";

import { identityConnectionsStyles } from "@/app/(authenticated)/account/identities/_components/identity-connections.styles.ts";
import { useIdentityConnections } from "@/app/(authenticated)/account/identities/_hooks/use-identity-connections.ts";
import { SystemStateFeedback } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { formatMessage } from "@/i18n/format.ts";
import { useLocale, useMessages } from "@/i18n/i18n-provider.tsx";
import type { Locale } from "@/i18n/locale.ts";
import type { Messages } from "@/i18n/messages/index.ts";
import { dateFormatFor } from "@/lib/relative-time.ts";

export function IdentityConnections({ initialIdentities }: { readonly initialIdentities: readonly OidcIdentity[] }) {
  const m = useMessages().accountPages.identities;
  const locale = useLocale();
  const styles = identityConnectionsStyles();
  const { cancelUnlink, confirmUnlink, identities, isPending, message, pendingIdentity, requestUnlink } =
    useIdentityConnections(initialIdentities);

  return (
    <>
      <SectionHeader title={m.title} description={m.description} />
      <SystemStateFeedback feedback={message} />
      {identities.length === 0 ? (
        <Panel flush>
          <EmptyState title={m.emptyTitle}>{m.emptyBody}</EmptyState>
        </Panel>
      ) : (
        <Panel flush footer={m.footer}>
          <ul className={styles.list()}>
            {identities.map((identity) => (
              <li className={styles.item()} key={identity.providerId}>
                <div className={styles.copy()}>
                  <strong className={styles.name()}>{identity.providerDisplayName}</strong>
                  <span className={styles.meta()}>{identityHistory(identity, m, locale)}</span>
                </div>
                <Button
                  aria-label={formatMessage(m.unlinkAria, { provider: identity.providerDisplayName })}
                  disabled={isPending}
                  onClick={() => requestUnlink(identity)}
                >
                  {m.unlink}
                </Button>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={isPending ? m.unlinking : m.unlink}
        description={formatMessage(m.confirmDescription, {
          provider: pendingIdentity?.providerDisplayName ?? m.fallbackProvider
        })}
        open={pendingIdentity !== undefined}
        title={m.confirmTitle}
        onCancel={cancelUnlink}
        onConfirm={confirmUnlink}
      />
    </>
  );
}

function identityHistory(identity: OidcIdentity, m: Messages["accountPages"]["identities"], locale: Locale): string {
  const linked = formatMessage(m.linked, { date: formatDate(identity.linkedAt, locale) });
  if (identity.lastAuthenticatedAt === null) return formatMessage(m.neverUsed, { linked });
  return formatMessage(m.lastSignIn, { date: formatDate(identity.lastAuthenticatedAt, locale), linked });
}

function formatDate(value: string, locale: Locale) {
  return dateFormatFor(locale, { dateStyle: "long" }).format(new Date(value));
}
