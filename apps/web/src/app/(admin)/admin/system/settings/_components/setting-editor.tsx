"use client";

import type { AdminPolicyImpact, AdminSetting, AdminSettingConstraint } from "@nuriteo/api-client";
import type { FormEvent } from "react";
import { tv } from "tailwind-variants";

import { ConsoleFeedback, Facts } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatCount, formatDuration } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useSettingEditor } from "#src/app/(admin)/admin/system/settings/_hooks/use-admin-settings.ts";
import {
  applyScopeLabel,
  choiceLabel,
  readableAmount,
  settingValueLabel
} from "#src/app/(admin)/admin/system/settings/_utils/setting-copy.ts";
import type { SettingDescriptor } from "#src/app/(admin)/admin/system/settings/_utils/setting-copy.ts";
import { Button } from "#src/components/ui/button.tsx";
import { SelectField } from "#src/components/ui/field.tsx";
import { Input } from "#src/components/ui/input.tsx";
import { SegmentedControl } from "#src/components/ui/segmented-control.tsx";
import { UnsavedChangesGuard } from "#src/components/unsaved-changes-guard.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

const editorStyles = tv({
  slots: {
    form: "grid gap-4 px-5 py-4 max-[48rem]:px-4",
    row: "grid grid-cols-[minmax(0,1fr)_17rem] items-start gap-x-8 gap-y-3 max-[48rem]:grid-cols-1",
    copy: "grid min-w-0 gap-0.5",
    label: "text-sm font-medium text-foreground",
    description: "m-0 text-sm text-muted-foreground text-pretty [word-break:keep-all]",
    control: "grid min-w-0 gap-2",
    number: "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 text-sm text-muted-foreground",
    hint: "m-0 text-xs text-muted-foreground",
    review: "grid gap-4 rounded-lg bg-subtle p-4",
    actions: "flex flex-wrap justify-end gap-2 max-[40rem]:[&_[data-slot=button]]:flex-1"
  }
});

const css = editorStyles();

export function SettingEditor({
  descriptor,
  initial,
  onRestartRequired
}: {
  readonly descriptor: SettingDescriptor;
  readonly initial: AdminSetting;
  readonly onRestartRequired: () => void;
}) {
  const t = useMessages();
  const copy = t.admin.settings.editor;
  const {
    differsFromDefault,
    discard,
    draft,
    edited,
    feedback,
    impact,
    mutation,
    onDraft,
    onUnlimited,
    refresh,
    resetDefault,
    review,
    setting,
    submit,
    unlimited
  } = useSettingEditor({ initial, label: descriptor.label, onRestartRequired });
  const controlId = `setting-${setting.key.replaceAll(".", "-")}`;
  const hintId = `${controlId}-hint`;
  const handleSubmit = impact === undefined ? reviewFirst : submit;
  const submitLabel = impact === undefined ? copy.review : copy.apply;
  const named = setting.constraint.kind === "boolean" || setting.constraint.kind === "enumeration";

  function reviewFirst(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (edited) void review();
  }

  return (
    <form className={css.form()} noValidate onSubmit={handleSubmit} aria-busy={mutation.isPending}>
      <div className={css.row()}>
        <div className={css.copy()}>
          {named ? (
            <span className={css.label()}>{descriptor.label}</span>
          ) : (
            <label className={css.label()} htmlFor={controlId}>
              {descriptor.label}
            </label>
          )}
          <p className={css.description()}>
            {descriptor.description}
            {setting.applyMode === "server_restart" ? copy.restartNote : ""}
          </p>
        </div>
        <div className={css.control()}>
          <SettingControl
            controlId={controlId}
            constraint={setting.constraint}
            descriptor={descriptor}
            disabled={mutation.isPending}
            draft={draft}
            hintId={hintId}
            unlimited={unlimited}
            onDraft={onDraft}
            onUnlimited={onUnlimited}
          />
          <p className={css.hint()} id={hintId}>
            {controlHint(setting, descriptor, draft, unlimited, t)}
          </p>
        </div>
      </div>

      <UnsavedChangesGuard when={edited} />
      {impact ? <ImpactPreview impact={impact.value} /> : null}
      {feedback ? (
        <ConsoleFeedback
          error={feedback.tone === "error"}
          action={
            feedback.reconcile && (
              <Button type="button" onClick={refresh}>
                {copy.reload}
              </Button>
            )
          }
        >
          {feedback.message}
        </ConsoleFeedback>
      ) : null}
      <div className={css.actions()} hidden={!edited && !differsFromDefault}>
        {differsFromDefault ? (
          <Button type="button" variant="ghost" disabled={mutation.isPending} onClick={resetDefault}>
            {copy.resetDefault}
          </Button>
        ) : null}
        {edited ? (
          <Button type="button" disabled={mutation.isPending} onClick={discard}>
            {copy.cancel}
          </Button>
        ) : null}
        {edited ? (
          <Button type="submit" variant="primary" disabled={mutation.isPending}>
            {submitLabel}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function SettingControl({
  constraint,
  controlId,
  descriptor,
  disabled,
  draft,
  hintId,
  onDraft,
  onUnlimited,
  unlimited
}: {
  readonly constraint: AdminSettingConstraint;
  readonly controlId: string;
  readonly descriptor: SettingDescriptor;
  readonly disabled: boolean;
  readonly draft: string;
  readonly hintId: string;
  readonly onDraft: (value: string) => void;
  readonly onUnlimited: (value: boolean) => void;
  readonly unlimited: boolean;
}) {
  const t = useMessages();
  const copy = t.admin.settings.editor;
  if (constraint.kind === "boolean") {
    return (
      <SegmentedControl
        aria-label={descriptor.label}
        disabled={disabled}
        options={[
          { value: "true", label: t.admin.settings.on },
          { value: "false", label: t.admin.settings.off }
        ]}
        value={draft === "true" ? "true" : "false"}
        width="full"
        onValueChange={onDraft}
      />
    );
  }
  if (constraint.kind === "enumeration") {
    return (
      <SelectField
        id={controlId}
        label={descriptor.label}
        labelHidden
        options={constraint.allowed.map((value) => ({ value, label: choiceLabel(value, t) }))}
        value={draft}
        disabled={disabled}
        onValueChange={onDraft}
      />
    );
  }
  if (
    constraint.kind === "unsigned_integer" ||
    constraint.kind === "optional_unsigned_integer" ||
    constraint.kind === "retention_days"
  ) {
    const nullable =
      constraint.kind === "optional_unsigned_integer" ||
      (constraint.kind === "retention_days" && constraint.allowUnlimited);
    const limitMode = unlimited ? "unlimited" : "limited";
    return (
      <>
        {nullable ? (
          <SegmentedControl
            aria-label={formatMessage(copy.limitMode, { label: descriptor.label })}
            disabled={disabled}
            options={[
              { value: "limited", label: copy.custom },
              { value: "unlimited", label: t.admin.settings.unlimited }
            ]}
            value={limitMode}
            width="full"
            onValueChange={(value) => onUnlimited(value === "unlimited")}
          />
        ) : null}
        <div className={css.number()} hidden={unlimited}>
          <Input
            aria-describedby={hintId}
            id={controlId}
            type="number"
            min={constraint.minimum}
            max={constraint.maximum}
            step="1"
            value={draft}
            disabled={disabled || unlimited}
            onChange={(event) => onDraft(event.currentTarget.value)}
          />
          {descriptor.unit ? <span>{t.admin.settings.units[descriptor.unit]}</span> : null}
        </div>
      </>
    );
  }
  return (
    <Input
      aria-describedby={hintId}
      autoComplete="off"
      disabled={disabled}
      id={controlId}
      maxLength={constraint.kind === "text" ? constraint.maximumBytes : undefined}
      type={constraint.kind === "email_address" ? "email" : "text"}
      value={draft}
      onChange={(event) => onDraft(event.currentTarget.value)}
    />
  );
}

function ImpactPreview({ impact }: { readonly impact: AdminPolicyImpact }) {
  const t = useMessages();
  const copy = t.admin.settings.editor;
  return (
    <div className={css.review()} role="status" aria-live="polite">
      <strong className="text-sm">{copy.impactTitle}</strong>
      <Facts
        items={[
          { label: copy.applyScope, value: applyScopeLabel(impact.applyScope, t) },
          {
            label: copy.affected,
            value: formatMessage(copy.items, { count: formatCount(impact.affectedResources, t) })
          },
          {
            label: copy.nonCompliant,
            value: formatMessage(copy.items, { count: formatCount(impact.nonCompliantResources, t) })
          },
          ...(impact.gracePeriodSeconds === null
            ? []
            : [{ label: copy.gracePeriod, value: gracePeriodLabel(impact.gracePeriodSeconds, t) }])
        ]}
      />
      <p className="m-0 text-sm text-muted-foreground">
        {copy.noAutoDelete}
        {impact.applyScope === "next_sweep" ? copy.nextSweepNote : ""}
        {impact.requiresRecentReauthentication ? copy.reauthNote : ""}
      </p>
    </div>
  );
}

function gracePeriodLabel(seconds: number, t: Messages): string {
  return seconds === 0 ? t.admin.settings.editor.none : formatDuration(seconds, t);
}

function controlHint(
  setting: AdminSetting,
  { unit }: SettingDescriptor,
  draft: string,
  unlimited: boolean,
  t: Messages
): string {
  const copy = t.admin.settings.editor;
  const readable = unlimited || draft === "" ? undefined : readableAmount(Number(draft), unit, t);
  const defaultLabel = formatMessage(copy.defaultValue, { value: settingValueLabel(setting, setting.defaultValue, t) });
  const atDefault = draft === String(setting.defaultValue ?? "") && unlimited === (setting.defaultValue === null);
  return readable === undefined || atDefault
    ? defaultLabel
    : formatMessage(copy.enteredValue, { default: defaultLabel, value: readable });
}
