"use client";

import type { AdminBackupConsole } from "@nuriteo/api-client";
import { useState } from "react";

import { ConsoleFeedback, Row, Rows } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatCount } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useBackupConsole } from "#src/app/(admin)/admin/operations/backups/_hooks/use-backup-console.ts";
import { Button } from "#src/components/ui/button.tsx";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

export function BackupActions({ initial }: { readonly initial: AdminBackupConsole }) {
  const copy = useMessages().admin.backups.runNow;
  const { feedback, mutation, run, state } = useBackupConsole(initial, { items: initial.operations, nextCursor: null });
  const [confirmingPrune, setConfirmingPrune] = useState(false);
  const expired = formatCount(state.pruneCandidates);

  async function prune() {
    await run("prune");
    setConfirmingPrune(false);
  }

  return (
    <>
      {feedback ? <ConsoleFeedback error={feedback.error}>{feedback.text}</ConsoleFeedback> : null}
      <Panel flush title={copy.title} description={copy.description}>
        <Rows>
          <Row title={copy.backupNow} description={copy.backupNowDescription}>
            <Button type="button" variant="primary" disabled={mutation.isPending} onClick={() => void run("create")}>
              {copy.backupNow}
            </Button>
          </Row>
          <Row title={copy.drill} description={copy.drillDescription}>
            <Button type="button" disabled={mutation.isPending} onClick={() => void run("drill")}>
              {copy.runDrill}
            </Button>
          </Row>
        </Rows>
      </Panel>
      {state.pruneCandidates === 0 ? (
        <Panel title={copy.prune}>
          <p className="m-0 text-sm text-muted-foreground">{copy.nothingToPrune}</p>
        </Panel>
      ) : (
        <Panel flush title={copy.prune} tone="danger">
          <Rows>
            <Row title={formatMessage(copy.expiredTitle, { count: expired })} description={copy.pruneDescription}>
              <Button
                type="button"
                variant="danger"
                disabled={mutation.isPending}
                onClick={() => setConfirmingPrune(true)}
              >
                {formatMessage(copy.deleteCount, { count: expired })}
              </Button>
            </Row>
          </Rows>
        </Panel>
      )}
      <ConfirmationDialog
        open={confirmingPrune}
        busy={mutation.isPending}
        title={formatMessage(copy.confirmTitle, { count: expired })}
        description={copy.confirmDescription}
        confirmLabel={mutation.isPending ? copy.requesting : formatMessage(copy.deleteCount, { count: expired })}
        onCancel={() => setConfirmingPrune(false)}
        onConfirm={() => void prune()}
      />
    </>
  );
}
