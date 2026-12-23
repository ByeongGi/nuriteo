"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";
import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { useProjectEnvironment } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/runtime/_hooks/use-project-environment.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { TextareaField, TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SegmentedControl } from "@/components/ui/segmented-control.tsx";
import { SwitchField } from "@/components/ui/switch.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

import type { ProjectEnvironmentTarget } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/runtime/_hooks/use-project-environment.ts";
import type { EnvironmentVariable, EnvironmentVariableKind, ProjectEnvironment } from "@nuriteo/api-client";

type EnvironmentMessages = WorkspacePagesMessages["project"]["environment"];

function kindOptions(e: EnvironmentMessages) {
  return [
    { label: e.kindPlain, value: "plain" },
    { label: e.kindSecret, value: "secret" }
  ] as const satisfies readonly { label: string; value: EnvironmentVariableKind }[];
}

const MASK = "••••••••";
const PREVIEW_CHARACTERS = 80;

export function ProjectEnvironmentSettings({
  initial,
  target
}: Readonly<{
  initial: ProjectEnvironment;
  target: ProjectEnvironmentTarget;
}>) {
  const state = useProjectEnvironment(target, initial);
  const { canEdit, items } = state.environment;
  const t = useMessages();
  const e = t.workspacePages.project.environment;

  return (
    <>
      <EnvironmentFeedback feedback={state.feedback} />
      <Panel
        description={canEdit ? e.descriptionEditable : e.descriptionReadOnly}
        flush={items.length > 0}
        title={items.length === 0 ? e.title : formatMessage(e.countTitle, { count: items.length })}
      >
        {items.length === 0 ? (
          <EmptyState title={e.emptyTitle}>{emptyDescription(canEdit, e)}</EmptyState>
        ) : (
          <RowList busy={state.isPending} label={e.title}>
            {items.map((variable) => (
              <VariableRow canEdit={canEdit} key={variable.name} state={state} variable={variable} />
            ))}
          </RowList>
        )}
      </Panel>
      {canEdit ? <VariableForm state={state} /> : null}
      {canEdit ? <DotenvImport state={state} /> : null}
      <ConfirmationDialog
        busy={state.isPending}
        confirmLabel={e.delete}
        description={e.deleteDescription}
        open={state.pendingDeletion !== undefined}
        title={formatMessage(e.deleteTitle, { name: state.pendingDeletion?.name ?? e.variable })}
        onCancel={() => state.setPendingDeletion(undefined)}
        onConfirm={() => void state.remove()}
      />
    </>
  );
}

type EnvironmentState = ReturnType<typeof useProjectEnvironment>;

function EnvironmentFeedback({ feedback }: Readonly<{ feedback: EnvironmentState["feedback"] }>) {
  if (feedback === undefined) return null;
  return <Feedback tone={feedback.error ? "error" : "success"}>{feedback.text}</Feedback>;
}

function emptyDescription(canEdit: boolean, e: EnvironmentMessages): string {
  return canEdit ? e.emptyEditable : e.emptyReadOnly;
}

function VariableRow({
  canEdit,
  state,
  variable
}: Readonly<{ canEdit: boolean; state: EnvironmentState; variable: EnvironmentVariable }>) {
  const t = useMessages();
  const e = t.workspacePages.project.environment;
  const badge =
    variable.kind === "secret" ? (
      <Badge size="sm" tone="warning" variant="status">
        {e.kindSecret}
      </Badge>
    ) : null;
  const actions = (
    <>
      <Button
        aria-label={formatMessage(e.rowChangeLabel, { name: variable.name })}
        disabled={state.isPending}
        size="sm"
        variant="ghost"
        onClick={() => state.startEditing(variable)}
      >
        {e.changeValue}
      </Button>
      <Button
        aria-label={formatMessage(e.rowDeleteLabel, { name: variable.name })}
        disabled={state.isPending}
        size="sm"
        variant="ghost"
        onClick={() => state.setPendingDeletion(variable)}
      >
        {e.delete}
      </Button>
    </>
  );
  return (
    <Row
      badges={badge}
      end={canEdit ? actions : undefined}
      meta={valuePreview(variable, canEdit, e)}
      name={variable.name}
      wide
    />
  );
}

function VariableForm({ state }: Readonly<{ state: EnvironmentState }>) {
  const { editing, isPending, kind } = state;
  const secret = kind === "secret";
  const t = useMessages();
  const e = t.workspacePages.project.environment;
  return (
    <Panel
      description={secret ? e.secretDescription : e.plainDescription}
      title={editing === undefined ? e.addTitle : formatMessage(e.editTitle, { name: editing.name })}
    >
      <form
        aria-busy={isPending}
        className="grid gap-4"
        key={editing?.name ?? "new"}
        onSubmit={(event) => void state.save(event)}
      >
        <SegmentedControl
          aria-label={e.kindLabel}
          disabled={isPending}
          options={kindOptions(e)}
          value={kind}
          onValueChange={state.setKind}
        />
        {editing === undefined ? (
          <TextField
            autoCapitalize="characters"
            autoComplete="off"
            className="font-mono"
            description={e.nameDescription}
            disabled={isPending}
            label={e.nameLabel}
            maxLength={128}
            name="name"
            required
            spellCheck={false}
          />
        ) : null}
        {secret ? (
          <SecretValueField editing={editing} isPending={isPending} />
        ) : (
          <PlainValueField editing={editing} isPending={isPending} />
        )}
        <div className="flex flex-wrap gap-2">
          <Button disabled={isPending} type="submit" variant="primary">
            {submitLabel(isPending, editing, e, t.workspacePages.common.saving)}
          </Button>
          {editing === undefined ? null : (
            <Button disabled={isPending} type="button" variant="ghost" onClick={() => state.startEditing(undefined)}>
              {t.common.cancel}
            </Button>
          )}
        </div>
      </form>
    </Panel>
  );
}

function SecretValueField({
  editing,
  isPending
}: Readonly<{ editing: EnvironmentVariable | undefined; isPending: boolean }>) {
  const t = useMessages();
  const e = t.workspacePages.project.environment;
  const description = editing?.kind === "secret" ? e.secretHidden : undefined;
  return (
    <TextField
      autoComplete="new-password"
      description={description}
      disabled={isPending}
      label={e.valueLabel}
      name="value"
      required
      spellCheck={false}
      type="password"
    />
  );
}

function PlainValueField({
  editing,
  isPending
}: Readonly<{ editing: EnvironmentVariable | undefined; isPending: boolean }>) {
  const current = editing?.kind === "plain" ? editing.value : null;
  const t = useMessages();
  const e = t.workspacePages.project.environment;
  return (
    <TextareaField
      className="font-mono"
      defaultValue={current ?? ""}
      description={e.multilineNote}
      disabled={isPending}
      label={e.valueLabel}
      name="value"
      rows={2}
      spellCheck={false}
    />
  );
}

function submitLabel(
  isPending: boolean,
  editing: EnvironmentVariable | undefined,
  e: EnvironmentMessages,
  saving: string
): string {
  if (isPending) return saving;
  return editing === undefined ? e.add : e.saveValue;
}

function DotenvImport({ state }: Readonly<{ state: EnvironmentState }>) {
  const { dotenv, dotenvEntryCount, dotenvProblems, isPending } = state;
  const ready = dotenvEntryCount > 0 && dotenvProblems.length === 0;
  const t = useMessages();
  const e = t.workspacePages.project.environment;
  return (
    <Panel description={e.importDescription} title={e.importTitle}>
      <form aria-busy={isPending} className="grid gap-4" onSubmit={(event) => void state.importDotenv(event)}>
        <TextareaField
          className="font-mono"
          description={dotenvEntryCount === 0 ? undefined : formatMessage(e.importFound, { count: dotenvEntryCount })}
          disabled={isPending}
          error={dotenvProblems.length === 0 ? undefined : dotenvProblems.slice(0, 3).join(" ")}
          label={e.importLabel}
          name="dotenv"
          placeholder={e.importPlaceholder}
          rows={6}
          spellCheck={false}
          value={dotenv}
          onChange={(event) => state.setDotenv(event.target.value)}
        />
        <SwitchField
          checked={state.importAsSecret}
          description={e.importAsSecretDescription}
          disabled={isPending}
          label={e.importAsSecret}
          onCheckedChange={state.setImportAsSecret}
        />
        <SwitchField
          checked={state.overwrite}
          description={e.overwriteDescription}
          disabled={isPending}
          label={e.overwrite}
          onCheckedChange={state.setOverwrite}
        />
        <Button className="justify-self-start" disabled={isPending || !ready} type="submit">
          {isPending ? e.importing : e.import}
        </Button>
      </form>
    </Panel>
  );
}

function valuePreview(variable: EnvironmentVariable, canEdit: boolean, e: EnvironmentMessages): string {
  if (variable.kind === "secret") return formatMessage(e.secretPreview, { mask: MASK });
  if (!canEdit || variable.value === null) return MASK;
  if (variable.value === "") return e.emptyValue;
  const firstLine = variable.value.split("\n", 1)[0] ?? "";
  const preview = [...firstLine].slice(0, PREVIEW_CHARACTERS).join("");
  return preview.length < variable.value.length ? `${preview}…` : preview;
}
