"use client";

import {
  ConsoleFeedback,
  Facts,
  Row,
  Rows,
  StatusSummary
} from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { useMaintenanceConsole } from "#src/app/(admin)/admin/operations/maintenance/_hooks/use-maintenance-console.ts";
import type { AdminMaintenanceStatus } from "#src/app/(admin)/admin/operations/maintenance/_utils/maintenance-model.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

const PHASE_TONES = { active: "success", draining: "warning", maintenance: "warning" } as const;

export function MaintenanceConsole({ initial }: { readonly initial: AdminMaintenanceStatus }) {
  const copy = useMessages().admin.maintenance;
  const { closeConfirmation, confirming, feedback, mutation, openConfirmation, reload, status, update } =
    useMaintenanceConsole(initial);
  const phase = copy.phases[status.phase];
  const enabled = status.phase === "maintenance";

  return (
    <Page aria-busy={mutation.isPending}>
      <PageHeader title={copy.title} description={copy.description} />
      <StatusSummary
        actions={
          <PhaseAction phase={status.phase} pending={mutation.isPending} onOpen={openConfirmation} onReload={reload} />
        }
        badge={phase.badge}
        description={phase.description}
        title={phase.title}
        tone={PHASE_TONES[status.phase]}
      >
        <Facts
          items={[
            { label: copy.writes, value: status.writeAdmissionOpen ? copy.open : copy.blocked },
            { label: copy.activeWrites, value: formatMessage(copy.writeCount, { count: status.activeWrites }) }
          ]}
        />
        {feedback ? (
          <ConsoleFeedback
            error={feedback.error}
            action={
              feedback.error && (
                <Button type="button" onClick={reload}>
                  {copy.checkStatus}
                </Button>
              )
            }
          >
            {feedback.text}
          </ConsoleFeedback>
        ) : null}
      </StatusSummary>
      <Panel flush title={status.phase === "active" ? copy.whenOn : copy.during} footer={copy.footer}>
        <Rows>
          <Row title={copy.viewProjects} description={copy.viewProjectsDescription}>
            <Badge size="sm" tone="success" variant="status">
              {copy.open}
            </Badge>
          </Row>
          <Row title={copy.saveEdit} description={copy.saveEditDescription}>
            <Badge size="sm" tone="warning" variant="status">
              {copy.block}
            </Badge>
          </Row>
          <Row title={copy.inflight} description={copy.inflightDescription}>
            <Badge size="sm" tone="neutral" variant="status">
              {copy.afterFinish}
            </Badge>
          </Row>
        </Rows>
      </Panel>
      <ConfirmationDialog
        open={confirming}
        busy={mutation.isPending}
        title={enabled ? copy.confirmOff : copy.confirmOn}
        description={enabled ? copy.confirmOffDescription : copy.confirmOnDescription}
        confirmLabel={confirmLabel(enabled, mutation.isPending, copy)}
        tone={enabled ? "primary" : "danger"}
        onCancel={closeConfirmation}
        onConfirm={() => void update(!enabled)}
      />
    </Page>
  );
}

function PhaseAction({
  onOpen,
  onReload,
  pending,
  phase
}: {
  readonly onOpen: () => void;
  readonly onReload: () => void;
  readonly pending: boolean;
  readonly phase: AdminMaintenanceStatus["phase"];
}) {
  const copy = useMessages().admin.maintenance;
  if (phase === "draining")
    return (
      <Button type="button" onClick={onReload}>
        {copy.checkStatus}
      </Button>
    );
  if (phase === "maintenance")
    return (
      <Button type="button" variant="primary" disabled={pending} onClick={onOpen}>
        {copy.turnOff}
      </Button>
    );
  return (
    <Button type="button" disabled={pending} onClick={onOpen}>
      {copy.turnOn}
    </Button>
  );
}

function confirmLabel(enabled: boolean, pending: boolean, copy: Messages["admin"]["maintenance"]): string {
  if (pending) return enabled ? copy.turningOff : copy.waiting;
  return enabled ? copy.turnOff : copy.turnOn;
}
