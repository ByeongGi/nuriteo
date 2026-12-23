"use client";

import type { EmailDelivery, EmailDeliveryCollection, EmailDeliveryState } from "@nuriteo/api-client";
import Link from "next/link";

import {
  ConsoleFeedback,
  RecordRow,
  Rows,
  StatusSummary,
  listPagination
} from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useEmailDeliveryConsole } from "#src/app/(admin)/admin/operations/email-deliveries/_hooks/use-email-delivery-console.ts";
import type { EmailDeliveryAction } from "#src/app/(admin)/admin/operations/email-deliveries/_hooks/use-email-delivery-console.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { SelectField } from "#src/components/ui/field.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

type Tone = "accent" | "danger" | "neutral" | "success" | "warning";

const STATE_TONES: Readonly<Record<EmailDeliveryState, Tone>> = {
  dead_letter: "danger",
  retry_wait: "warning",
  pending: "neutral",
  sending: "accent",
  sent: "success",
  canceled: "neutral"
};

function lookup(table: object, key: string): string | undefined {
  return Object.hasOwn(table, key) ? (table as Readonly<Record<string, string>>)[key] : undefined;
}

export function EmailDeliveryConsole({ initial }: { readonly initial: EmailDeliveryCollection }) {
  const t = useMessages();
  const copy = t.admin.emailDeliveries;
  const stateOptions = (Object.keys(STATE_TONES) as EmailDeliveryState[]).map((value) => ({
    value,
    label: copy.states[value].label
  }));
  const {
    cancelConfirmation,
    collection,
    confirm,
    confirmation,
    feedback,
    mutation,
    nextPage,
    pageIndex,
    pages,
    previousPage,
    requestConfirmation,
    selectState,
    state
  } = useEmailDeliveryConsole(initial);

  return (
    <Page aria-busy={mutation.isPending}>
      <PageHeader title={copy.title} description={copy.description} />
      {collection.smtpConfigured ? null : (
        <StatusSummary
          actions={<Button render={<Link href="/admin/system/settings?category=smtp" />}>{copy.smtpSettings}</Button>}
          badge={copy.smtpOffBadge}
          tone="warning"
          title={copy.smtpOffTitle}
          description={copy.smtpOffDescription}
        />
      )}
      {feedback ? <ConsoleFeedback error={feedback.error}>{feedback.text}</ConsoleFeedback> : null}
      <Panel
        flush
        title={copy.history}
        actions={
          <SelectField
            className="w-44"
            label={copy.stateLabel}
            labelHidden
            options={stateOptions}
            value={state}
            disabled={mutation.isPending}
            onValueChange={(next) => void selectState(next as EmailDeliveryState)}
          />
        }
        footer={listPagination({
          busy: mutation.isPending,
          hasNext: pageIndex < pages.length - 1 || collection.nextCursor !== null,
          hasPrevious: pageIndex > 0,
          label: copy.pages,
          onNext: () => void nextPage(),
          onPrevious: previousPage,
          page: pageIndex + 1
        })}
      >
        {collection.items.length === 0 ? (
          <EmptyState title={formatMessage(copy.emptyTitle, { state: copy.states[state].label })}>
            {copy.states[state].empty}
          </EmptyState>
        ) : (
          <Rows>
            {collection.items.map((delivery) => (
              <DeliveryRow
                delivery={delivery}
                disabled={mutation.isPending}
                key={delivery.id}
                onAction={requestConfirmation}
              />
            ))}
          </Rows>
        )}
      </Panel>
      <DeliveryConfirmation
        busy={mutation.isPending}
        confirmation={confirmation}
        onCancel={cancelConfirmation}
        onConfirm={() => void confirm()}
      />
    </Page>
  );
}

function DeliveryRow({
  delivery,
  disabled,
  onAction
}: {
  readonly delivery: EmailDelivery;
  readonly disabled: boolean;
  readonly onAction: (action: EmailDeliveryAction) => void;
}) {
  const t = useMessages();
  const copy = t.admin.emailDeliveries;
  const failure =
    delivery.errorClass === null ? undefined : (lookup(copy.failures, delivery.errorClass) ?? copy.unknownFailure);
  const cancelable = delivery.state === "pending" || delivery.state === "retry_wait";
  let action;
  if (delivery.state === "dead_letter")
    action = (
      <Button
        type="button"
        aria-label={formatMessage(copy.retryLabel, { email: delivery.recipientEmail })}
        disabled={disabled}
        onClick={() => onAction({ delivery, operation: "retry" })}
      >
        {copy.retry}
      </Button>
    );
  if (cancelable)
    action = (
      <Button
        type="button"
        aria-label={formatMessage(copy.cancelLabel, { email: delivery.recipientEmail })}
        disabled={disabled}
        onClick={() => onAction({ delivery, operation: "cancel" })}
      >
        {copy.cancel}
      </Button>
    );
  return (
    <RecordRow
      actions={action}
      details={[
        { label: copy.attempts, value: formatMessage(copy.attemptCount, { count: delivery.attemptCount }) },
        { label: copy.smtpCode, value: delivery.smtpCode ?? copy.none },
        { label: copy.templateCode, mono: true, value: delivery.templateId },
        { label: copy.resource, mono: true, value: `${delivery.resourceType} ${delivery.resourceId}` },
        { label: copy.deliveryId, mono: true, value: delivery.id }
      ]}
    >
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="flex flex-wrap items-center gap-2 font-medium text-foreground [overflow-wrap:anywhere]">
          {delivery.recipientEmail}
          <Badge size="sm" tone={STATE_TONES[delivery.state]} variant="status">
            {copy.states[delivery.state].label}
          </Badge>
        </span>
        <span className="text-muted-foreground">
          {lookup(copy.templates, delivery.templateId) ?? copy.notification} ·{" "}
          <time dateTime={delivery.updatedAt}>{formatDateTime(delivery.updatedAt, t)}</time>
        </span>
        {failure ? <span className="text-danger">{failure}.</span> : null}
      </span>
    </RecordRow>
  );
}

function DeliveryConfirmation({
  busy,
  confirmation,
  onCancel,
  onConfirm
}: {
  readonly busy: boolean;
  readonly confirmation: EmailDeliveryAction | undefined;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const copy = useMessages().admin.emailDeliveries;
  const recipient = confirmation?.delivery.recipientEmail ?? "";
  if (confirmation?.operation === "cancel") {
    return (
      <ConfirmationDialog
        open
        busy={busy}
        cancelLabel={copy.back}
        confirmLabel={busy ? copy.canceling : copy.cancel}
        title={copy.cancelTitle}
        description={formatMessage(copy.cancelDescription, { email: recipient })}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    );
  }
  return (
    <ConfirmationDialog
      open={confirmation !== undefined}
      busy={busy}
      confirmLabel={busy ? copy.requesting : copy.retry}
      title={copy.retryTitle}
      description={formatMessage(copy.retryDescription, { email: recipient })}
      tone="primary"
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
