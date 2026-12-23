"use client";

import type { AdminPolicyCleanupPreview } from "@nuriteo/api-client";
import Link from "next/link";

import { ConsoleFeedback, Facts, StatusSummary } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatBytes, formatCount, formatDuration } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useCleanupPreview } from "#src/app/(admin)/admin/operations/storage-cleanup/_hooks/use-cleanup-preview.ts";
import { Button } from "#src/components/ui/button.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

export function StorageCleanupPreview({ initial }: { readonly initial: AdminPolicyCleanupPreview }) {
  const t = useMessages();
  const copy = t.admin.storageCleanup;
  const { failure, mutation, preview, refresh } = useCleanupPreview(initial);
  const candidates = preview.eligibleCandidates;
  const reachedLimit = candidates >= preview.batchLimit;
  const amount = formatMessage(reachedLimit ? copy.amountAtLeast : copy.amount, { count: formatCount(candidates, t) });

  return (
    <Page aria-busy={mutation.isPending}>
      <PageHeader
        back={{ href: "/admin/operations", label: copy.back }}
        title={copy.title}
        description={copy.description}
      />
      <StatusSummary
        actions={
          <>
            <Button type="button" onClick={refresh} disabled={mutation.isPending}>
              {mutation.isPending ? copy.checking : copy.recheck}
            </Button>
            <Button render={<Link href="/admin/system/settings?category=object_storage" />}>{copy.settings}</Button>
          </>
        }
        badge={preview.gcEnabled ? copy.gcOn : copy.gcOff}
        tone={preview.gcEnabled ? "success" : "warning"}
        title={candidates === 0 ? copy.nothing : formatMessage(copy.candidates, { amount })}
        description={cleanupNote(preview, t)}
      >
        <Facts
          items={[
            { label: copy.files, value: amount },
            {
              label: copy.space,
              value: reachedLimit
                ? formatMessage(copy.spaceAtLeast, { size: formatBytes(preview.expectedReclaimBytes, t) })
                : formatBytes(preview.expectedReclaimBytes, t)
            },
            {
              label: copy.grace,
              value: preview.gracePeriodSeconds === 0 ? copy.none : formatDuration(preview.gracePeriodSeconds, t)
            }
          ]}
        />
        {reachedLimit ? (
          <p className="m-0 text-sm text-muted-foreground">
            {formatMessage(copy.limitNote, { count: formatCount(preview.batchLimit, t) })}
          </p>
        ) : null}
        {failure ? <ConsoleFeedback error>{copy.failed}</ConsoleFeedback> : null}
      </StatusSummary>
    </Page>
  );
}

function cleanupNote({ eligibleCandidates, gcEnabled }: AdminPolicyCleanupPreview, t: Messages): string {
  const copy = t.admin.storageCleanup;
  if (!gcEnabled) return copy.gcDisabledNote;
  if (eligibleCandidates === 0) return copy.idleNote;
  return copy.pendingNote;
}
