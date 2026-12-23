"use client";

import type { AdminBackupConsole, AdminBackupPolicyUpdate } from "@nuriteo/api-client";

import { ConsoleFeedback, Row, Rows } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import {
  useBackupConsole,
  useRetentionField
} from "#src/app/(admin)/admin/operations/backups/_hooks/use-backup-console.ts";
import { Button } from "#src/components/ui/button.tsx";
import { SelectField, TextField } from "#src/components/ui/field.tsx";
import { NumberField } from "#src/components/ui/number-field.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { SegmentedControl } from "#src/components/ui/segmented-control.tsx";
import { UnsavedChangesGuard } from "#src/components/unsaved-changes-guard.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

const TIMEZONES = ["Asia/Seoul", "UTC", "Asia/Tokyo", "Europe/London", "America/New_York"] as const;

const DRILL_FREQUENCIES = ["off", "weekly", "monthly", "quarterly"] as const;

type PolicyMessages = Messages["admin"]["backups"]["policy"];

export function BackupPolicyForm({ initial }: { readonly initial: AdminBackupConsole }) {
  const copy = useMessages().admin.backups.policy;
  const { draft, feedback, isEdited, mutation, savePolicy, setDraft } = useBackupConsole(initial, {
    items: initial.operations,
    nextCursor: null
  });
  const change = (values: Partial<AdminBackupPolicyUpdate>) => setDraft({ ...draft, ...values });

  return (
    <form aria-busy={mutation.isPending} className="grid gap-6" onSubmit={savePolicy}>
      <Panel flush title={copy.schedule}>
        <Rows>
          <Row title={copy.automatic} description={draft.enabled ? copy.enabledDescription : copy.disabledDescription}>
            <SegmentedControl
              aria-label={copy.automatic}
              options={[
                { value: "enabled", label: copy.on },
                { value: "disabled", label: copy.off }
              ]}
              value={draft.enabled ? "enabled" : "disabled"}
              onValueChange={(value) => change({ enabled: value === "enabled" })}
            />
          </Row>
          {draft.enabled ? (
            <>
              <NumberRow
                label={copy.interval}
                description={copy.intervalDescription}
                unit={copy.hours}
                value={draft.intervalHours}
                min={1}
                max={168}
                onChange={(intervalHours) => change({ intervalHours })}
              />
              <Row title={copy.baseTime} description={copy.baseTimeDescription}>
                <TextField
                  className="w-36"
                  label={copy.backupTime}
                  labelHidden
                  type="time"
                  value={draft.scheduleTime}
                  onChange={(event) => change({ scheduleTime: event.currentTarget.value })}
                  required
                />
                <SelectField
                  className="w-64 max-w-full"
                  label={copy.backupTimezone}
                  labelHidden
                  options={timeZoneOptions(draft.scheduleTimezone, copy)}
                  value={draft.scheduleTimezone}
                  onValueChange={(scheduleTimezone) => change({ scheduleTimezone })}
                  required
                />
              </Row>
            </>
          ) : null}
        </Rows>
      </Panel>

      <Panel flush title={copy.retention} description={copy.retentionDescription}>
        <Rows>
          <RetentionRow
            label={copy.daily}
            description={copy.dailyDescription}
            value={draft.dailyRetention}
            max={365}
            onChange={(dailyRetention) => change({ dailyRetention })}
          />
          <RetentionRow
            label={copy.weekly}
            description={copy.weeklyDescription}
            value={draft.weeklyRetention}
            max={104}
            onChange={(weeklyRetention) => change({ weeklyRetention })}
          />
          <RetentionRow
            label={copy.monthly}
            description={copy.monthlyDescription}
            value={draft.monthlyRetention}
            max={120}
            onChange={(monthlyRetention) => change({ monthlyRetention })}
          />
          <NumberRow
            label={copy.failed}
            description={copy.failedDescription}
            unit={copy.days}
            value={draft.failedRetentionDays}
            min={1}
            max={90}
            onChange={(failedRetentionDays) => change({ failedRetentionDays })}
          />
          <NumberRow
            label={copy.multipart}
            description={copy.multipartDescription}
            unit={copy.hours}
            value={draft.multipartCleanupHours}
            min={1}
            max={168}
            onChange={(multipartCleanupHours) => change({ multipartCleanupHours })}
          />
        </Rows>
      </Panel>

      <Panel flush title={copy.alerts}>
        <Rows>
          <NumberRow
            label={copy.warning}
            description={copy.warningDescription}
            unit={copy.hours}
            value={draft.warningAfterHours}
            min={1}
            max={720}
            onChange={(warningAfterHours) => change({ warningAfterHours })}
          />
          <NumberRow
            label={copy.critical}
            description={copy.criticalDescription}
            unit={copy.times}
            value={draft.criticalAfterFailures}
            min={1}
            max={100}
            onChange={(criticalAfterFailures) => change({ criticalAfterFailures })}
          />
        </Rows>
      </Panel>

      <Panel flush title={copy.drill} description={copy.drillDescription}>
        <Rows>
          <Row title={copy.drillFrequency}>
            <SelectField
              className="w-40"
              label={copy.drillFrequencyLabel}
              labelHidden
              options={DRILL_FREQUENCIES.map((value) => ({ value, label: copy.drillFrequencies[value] }))}
              value={draft.drillFrequency}
              onValueChange={(drillFrequency) =>
                change({ drillFrequency: drillFrequency as AdminBackupPolicyUpdate["drillFrequency"] })
              }
            />
          </Row>
          {draft.drillFrequency === "off" ? null : (
            <Row title={copy.baseTime}>
              <TextField
                className="w-36"
                label={copy.drillTime}
                labelHidden
                type="time"
                value={draft.drillTime}
                onChange={(event) => change({ drillTime: event.currentTarget.value })}
                required
              />
              <SelectField
                className="w-64 max-w-full"
                label={copy.drillTimezone}
                labelHidden
                options={timeZoneOptions(draft.drillTimezone, copy)}
                value={draft.drillTimezone}
                onValueChange={(drillTimezone) => change({ drillTimezone })}
                required
              />
            </Row>
          )}
        </Rows>
      </Panel>

      {feedback ? <ConsoleFeedback error={feedback.error}>{feedback.text}</ConsoleFeedback> : null}
      <UnsavedChangesGuard when={isEdited} />
      <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border bg-background px-1 py-4">
        <Button type="submit" variant="primary" disabled={mutation.isPending}>
          {mutation.isPending ? copy.saving : copy.save}
        </Button>
        <span className="text-sm text-muted-foreground">
          {isEdited ? copy.unsaved : ""}
          {copy.reauth}
        </span>
      </div>
    </form>
  );
}

function NumberRow({
  description,
  label,
  max,
  min,
  onChange,
  unit,
  value
}: {
  readonly description: string;
  readonly label: string;
  readonly max: number;
  readonly min: number;
  readonly onChange: (value: number) => void;
  readonly unit: string;
  readonly value: number;
}) {
  return (
    <Row title={label} description={description}>
      <NumberField
        className="w-32"
        label={label}
        labelHidden
        value={value}
        min={min}
        max={max}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
        required
      />
      <span className="w-8 text-sm text-muted-foreground">{unit}</span>
    </Row>
  );
}

function RetentionRow({
  description,
  label,
  max,
  onChange,
  value
}: {
  readonly description: string;
  readonly label: string;
  readonly max: number;
  readonly onChange: (value: number | null) => void;
  readonly value: number | null;
}) {
  const copy = useMessages().admin.backups.policy;
  const { changeFinite, lastFiniteValue } = useRetentionField(value);
  return (
    <Row title={label} description={description}>
      <SegmentedControl
        aria-label={formatMessage(copy.retentionMode, { label })}
        options={[
          { value: "limited", label: copy.limited },
          { value: "unlimited", label: copy.unlimited }
        ]}
        value={value === null ? "unlimited" : "limited"}
        onValueChange={(mode) => onChange(mode === "unlimited" ? null : lastFiniteValue)}
      />
      {value === null ? null : (
        <span className="flex items-center gap-2">
          <NumberField
            className="w-32"
            label={formatMessage(copy.countLabel, { label })}
            labelHidden
            value={value}
            min={0}
            max={max}
            onValueChange={(next) => {
              if (next !== null) changeFinite(next, onChange);
            }}
            required
          />
          <span className="w-8 text-sm text-muted-foreground">{copy.items}</span>
        </span>
      )}
    </Row>
  );
}

function timeZoneOptions(
  current: string,
  copy: PolicyMessages
): readonly { readonly label: string; readonly value: string }[] {
  const options = TIMEZONES.map((value) => ({ value, label: copy.timezones[value] }));
  return TIMEZONES.some((value) => value === current) ? options : [{ value: current, label: current }, ...options];
}
