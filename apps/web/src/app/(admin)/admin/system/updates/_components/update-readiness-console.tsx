"use client";

import {
  ConsoleFeedback,
  Details,
  Disclosure,
  Facts,
  Row,
  Rows,
  StatusSummary
} from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useUpdateReadinessConsole } from "#src/app/(admin)/admin/system/updates/_hooks/use-update-readiness-console.ts";
import { blockerCopy, updateValueLabel } from "#src/app/(admin)/admin/system/updates/_utils/update-copy.ts";
import type { AdminUpdateReadiness } from "#src/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { Button } from "#src/components/ui/button.tsx";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

const STATE_TONES = { blocked: "warning", current: "success", ready: "accent" } as const;

export function UpdateReadinessConsole({ readiness }: { readonly readiness: AdminUpdateReadiness }) {
  const t = useMessages();
  const updateCopy = t.admin.updates;
  const { approve, closeConfirmation, confirming, error, mutation, notice, openConfirmation } =
    useUpdateReadinessConsole(readiness);
  const { compatibility, preflight } = readiness;
  const target = updateValueLabel(readiness.targetRelease, t);

  return (
    <>
      <StatusSummary
        {...updateCopy.states[readiness.state]}
        tone={STATE_TONES[readiness.state]}
        actions={
          readiness.approvalAllowed ? (
            <Button type="button" variant="primary" disabled={mutation.isPending} onClick={openConfirmation}>
              {updateCopy.approve}
            </Button>
          ) : undefined
        }
      >
        <Facts
          items={[
            { label: updateCopy.installed, value: readiness.currentRelease },
            ...(readiness.state === "current" ? [] : [{ label: updateCopy.target, value: target }]),
            {
              label: updateCopy.checkedAt,
              value: <time dateTime={readiness.generatedAt}>{formatDateTime(readiness.generatedAt, t)}</time>
            }
          ]}
        />
        {notice ? <ConsoleFeedback error={false}>{notice}</ConsoleFeedback> : null}
        {error ? <ConsoleFeedback error>{error}</ConsoleFeedback> : null}
      </StatusSummary>

      {readiness.blockers.length > 0 ? (
        <Panel flush title={updateCopy.blockersTitle} description={updateCopy.blockersDescription}>
          <Rows>
            {readiness.blockers.map((blocker) => {
              const blockerText = blockerCopy(blocker, t);
              return <Row key={blocker.code} title={blockerText.title} description={blockerText.action} />;
            })}
          </Rows>
        </Panel>
      ) : null}

      <Disclosure title={updateCopy.technical}>
        <Details
          items={[
            {
              label: updateCopy.preflight,
              value: preflight.state === "passed" ? updateCopy.passed : updateCopy.stopped
            },
            ...(preflight.blockerCode === null
              ? []
              : [{ label: updateCopy.blockerCode, mono: true, value: preflight.blockerCode }]),
            { label: updateCopy.targetRelease, mono: true, value: readiness.targetRelease },
            {
              label: updateCopy.schemaState,
              value:
                preflight.schemaState === null ? updateCopy.unavailable : updateValueLabel(preflight.schemaState, t)
            },
            {
              label: updateCopy.schemaVersion,
              value: formatMessage(updateCopy.migrations, {
                current: preflight.currentMigration ?? updateCopy.unavailable,
                target: preflight.targetMigration ?? updateCopy.unavailable
              })
            },
            { label: updateCopy.registryVersion, value: compatibility.configurationRegistryVersion },
            { label: updateCopy.schemaPolicy, value: updateValueLabel(compatibility.schemaPolicy, t) },
            { label: updateCopy.objectPolicy, value: updateValueLabel(compatibility.objectPolicy, t) },
            { label: updateCopy.imagePolicy, value: updateValueLabel(compatibility.imagePolicy, t) },
            { label: updateCopy.failurePolicy, value: updateValueLabel(compatibility.failurePolicy, t) }
          ]}
        />
        <p className="m-0">{updateCopy.deployNote}</p>
      </Disclosure>

      <ConfirmationDialog
        open={confirming}
        busy={mutation.isPending}
        title={updateCopy.confirmTitle}
        description={formatMessage(updateCopy.confirmDescription, { target })}
        confirmLabel={mutation.isPending ? updateCopy.recording : updateCopy.record}
        tone="primary"
        onCancel={closeConfirmation}
        onConfirm={() => void approve()}
      />
    </>
  );
}
