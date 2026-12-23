"use client";

import type { AdminBackupConsole, AdminBackupOperationCollection } from "@nuriteo/api-client";

import {
  ConsoleFeedback,
  Facts,
  Row,
  Rows,
  StatusSummary,
  listPagination
} from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatBytes, formatCount, formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import {
  backupActionLabel,
  useBackupConsole
} from "#src/app/(admin)/admin/operations/backups/_hooks/use-backup-console.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

type Operation = AdminBackupOperationCollection["items"][number];

const OPERATION_TONES = {
  cancelled: "neutral",
  failed: "danger",
  queued: "neutral",
  running: "accent",
  succeeded: "success"
} as const satisfies Record<Operation["state"], string>;

type BackupMessages = Messages["admin"]["backups"]["overview"];

function alertCopy(
  copy: BackupMessages,
  code: string
): { readonly description: string; readonly title: string } | undefined {
  return Object.hasOwn(copy.alerts, code)
    ? (copy.alerts as Readonly<Record<string, { readonly description: string; readonly title: string }>>)[code]
    : undefined;
}

export function BackupOverview({
  initial,
  initialOperations
}: {
  readonly initial: AdminBackupConsole;
  readonly initialOperations: AdminBackupOperationCollection;
}) {
  const t = useMessages();
  const copy = t.admin.backups.overview;
  const {
    feedback,
    mutation,
    nextOperationPage,
    operationPage,
    operationPageIndex,
    operationPageLoading,
    operationPages,
    previousOperationPage,
    run,
    state
  } = useBackupConsole(initial, initialOperations);
  const latest = state.restorePoints[0];
  const { policy } = state;

  return (
    <>
      <StatusSummary
        {...backupHealth(state.alerts, copy)}
        actions={
          <Button type="button" variant="primary" disabled={mutation.isPending} onClick={() => void run("create")}>
            {mutation.isPending ? copy.requesting : copy.backupNow}
          </Button>
        }
      >
        <Facts
          items={[
            { label: copy.lastBackup, value: latest === undefined ? copy.none : formatDateTime(latest.completedAt, t) },
            {
              label: copy.kept,
              value: formatMessage(copy.count, { count: formatCount(state.restorePoints.length, t) })
            },
            {
              label: copy.automatic,
              value: policy.enabled ? formatMessage(copy.everyHours, { hours: policy.intervalHours }) : copy.off
            }
          ]}
        />
        {feedback ? <ConsoleFeedback error={feedback.error}>{feedback.text}</ConsoleFeedback> : null}
      </StatusSummary>

      {state.alerts.length > 1 ? (
        <Panel flush title={copy.issuesTitle}>
          <Rows>
            {state.alerts.map((alert) => {
              const known = alertCopy(copy, alert.code);
              const title = known?.title ?? alert.message;
              const description = known?.description;
              return (
                <Row
                  key={alert.code}
                  title={
                    <>
                      <AlertBadge level={alert.level} />
                      <span>{title}</span>
                    </>
                  }
                  description={description}
                />
              );
            })}
          </Rows>
        </Panel>
      ) : null}

      {state.restorePoints.length > 0 ? (
        <Panel flush title={copy.kept} description={copy.keptDescription}>
          <Rows>
            {state.restorePoints.map((point) => (
              <Row
                key={point.id}
                title={<time dateTime={point.completedAt}>{formatDateTime(point.completedAt, t)}</time>}
                description={formatMessage(copy.pointDescription, {
                  count: formatCount(point.objectCount, t),
                  retention: retentionLabel(point.retainedAs, copy),
                  size: formatBytes(point.payloadBytes, t)
                })}
              >
                <Button
                  type="button"
                  aria-label={formatMessage(copy.verifyLabel, { time: formatDateTime(point.completedAt, t) })}
                  disabled={mutation.isPending}
                  onClick={() => void run("verify", point.id)}
                >
                  {copy.verify}
                </Button>
              </Row>
            ))}
          </Rows>
        </Panel>
      ) : null}

      <Panel
        flush
        title={copy.history}
        footer={listPagination({
          busy: operationPageLoading,
          hasNext: operationPageIndex < operationPages.length - 1 || operationPage.nextCursor !== null,
          hasPrevious: operationPageIndex > 0,
          label: copy.historyPages,
          onNext: () => void nextOperationPage(),
          onPrevious: previousOperationPage,
          page: operationPageIndex + 1
        })}
      >
        {operationPage.items.length === 0 ? (
          <EmptyState title={copy.emptyTitle}>{copy.emptyBody}</EmptyState>
        ) : (
          <Rows>
            {operationPage.items.map((operation) => (
              <OperationRow key={operation.id} operation={operation} />
            ))}
          </Rows>
        )}
      </Panel>
    </>
  );
}

function OperationRow({ operation }: { readonly operation: Operation }) {
  const t = useMessages();
  const copy = t.admin.backups.overview;
  const tone = OPERATION_TONES[operation.state];
  return (
    <Row
      title={backupActionLabel(operation.kind, t)}
      description={
        <>
          <time dateTime={operation.requestedAt}>{formatDateTime(operation.requestedAt, t)}</time> ·{" "}
          {operation.source === "manual" ? copy.manual : copy.scheduled}
          {operation.failureCode ? (
            <>
              {" "}
              · {copy.errorCode} <code>{operation.failureCode}</code>
            </>
          ) : null}
        </>
      }
    >
      <Badge size="sm" tone={tone} variant="status">
        {copy.operationStates[operation.state]}
      </Badge>
    </Row>
  );
}

function AlertBadge({ level }: { readonly level: AdminBackupConsole["alerts"][number]["level"] }) {
  const copy = useMessages().admin.backups.overview;
  return level === "critical" ? (
    <Badge size="sm" tone="danger" variant="status">
      {copy.critical}
    </Badge>
  ) : (
    <Badge size="sm" tone="warning" variant="status">
      {copy.warning}
    </Badge>
  );
}

function backupHealth(
  alerts: AdminBackupConsole["alerts"],
  copy: BackupMessages
): {
  readonly badge: string;
  readonly description: string;
  readonly title: string;
  readonly tone: "danger" | "success" | "warning";
} {
  const [first] = alerts;
  if (first === undefined)
    return {
      badge: copy.healthyBadge,
      tone: "success",
      title: copy.healthyTitle,
      description: copy.healthyDescription
    };
  const critical = alerts.some((alert) => alert.level === "critical");
  const severity = { badge: critical ? copy.critical : copy.warning, tone: critical ? "danger" : "warning" } as const;
  if (alerts.length > 1)
    return {
      ...severity,
      title: formatMessage(copy.manyIssues, { count: alerts.length }),
      description: copy.manyIssuesDescription
    };
  const known = alertCopy(copy, first.code);
  return { ...severity, title: known?.title ?? first.message, description: known?.description ?? copy.checkHistory };
}

function retentionLabel(retainedAs: readonly string[], copy: BackupMessages): string {
  if (retainedAs.length === 0) return copy.expired;
  const labels: Readonly<Record<string, string>> = copy.retention;
  return formatMessage(copy.retainedAs, {
    periods: retainedAs.map((value) => (Object.hasOwn(labels, value) ? labels[value] : value)).join(", ")
  });
}
