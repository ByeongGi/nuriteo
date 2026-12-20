"use client";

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

const KIND_OPTIONS = [
  { label: "일반 변수", value: "plain" },
  { label: "시크릿", value: "secret" }
] as const satisfies readonly { label: string; value: EnvironmentVariableKind }[];

const MASK = "••••••••";
const PREVIEW_CHARACTERS = 80;

export function ProjectEnvironmentSettings({ initial, target }: Readonly<{
  initial: ProjectEnvironment;
  target: ProjectEnvironmentTarget;
}>) {
  const state = useProjectEnvironment(target, initial);
  const { canEdit, items } = state.environment;

  return (
    <>
      <EnvironmentFeedback feedback={state.feedback} />
      <Panel
        description={canEdit
          ? "Studio의 터미널과 개발 서버가 이 값을 환경 변수로 받습니다. 바꾼 값은 Studio를 다시 열면 적용됩니다."
          : "이 프로젝트에 정해 둔 환경 변수의 이름입니다. 값은 쓰기 권한이 있는 사람만 보고 바꿀 수 있습니다."}
        flush={items.length > 0}
        title={items.length === 0 ? "환경 변수" : `환경 변수 ${items.length}개`}
      >
        {items.length === 0 ? (
          <EmptyState title="아직 정해 둔 환경 변수가 없습니다">{emptyDescription(canEdit)}</EmptyState>
        ) : (
          <RowList busy={state.isPending} label="환경 변수">
            {items.map((variable) => <VariableRow canEdit={canEdit} key={variable.name} state={state} variable={variable} />)}
          </RowList>
        )}
      </Panel>
      {canEdit ? <VariableForm state={state} /> : null}
      {canEdit ? <DotenvImport state={state} /> : null}
      <ConfirmationDialog
        busy={state.isPending}
        confirmLabel="삭제"
        description="Studio를 다시 열면 이 변수가 빠집니다. 열려 있는 Studio의 프로세스에는 남아 있습니다."
        open={state.pendingDeletion !== undefined}
        title={`${state.pendingDeletion?.name ?? "변수"}을(를) 삭제할까요?`}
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

function emptyDescription(canEdit: boolean): string {
  return canEdit ? "아래에서 하나씩 추가하거나 .env 내용을 붙여넣어 한 번에 가져오세요." : "쓰기 권한이 있는 멤버가 추가하면 여기에 이름이 보입니다.";
}

function VariableRow({ canEdit, state, variable }: Readonly<{ canEdit: boolean; state: EnvironmentState; variable: EnvironmentVariable }>) {
  const badge = variable.kind === "secret" ? <Badge size="sm" tone="warning" variant="status">시크릿</Badge> : null;
  const actions = (
    <>
      <Button aria-label={`${variable.name} 값 바꾸기`} disabled={state.isPending} size="sm" variant="ghost" onClick={() => state.startEditing(variable)}>값 바꾸기</Button>
      <Button aria-label={`${variable.name} 삭제`} disabled={state.isPending} size="sm" variant="ghost" onClick={() => state.setPendingDeletion(variable)}>삭제</Button>
    </>
  );
  return <Row badges={badge} end={canEdit ? actions : undefined} meta={valuePreview(variable, canEdit)} name={variable.name} wide />;
}

function VariableForm({ state }: Readonly<{ state: EnvironmentState }>) {
  const { editing, isPending, kind } = state;
  const secret = kind === "secret";
  return (
    <Panel
      description={secret
        ? "시크릿은 암호화해 저장하고, 저장한 뒤에는 누구도 값을 다시 볼 수 없습니다. 복제·공유 링크·다운로드·예제 게시에도 들어가지 않습니다."
        : "일반 변수의 값은 쓰기 권한이 있는 멤버에게 보입니다. API 키처럼 감춰야 하는 값은 시크릿으로 저장하세요."}
      title={editing === undefined ? "변수 추가" : `${editing.name} 값 바꾸기`}
    >
      <form aria-busy={isPending} className="grid gap-4" key={editing?.name ?? "new"} onSubmit={(event) => void state.save(event)}>
        <SegmentedControl aria-label="변수 종류" disabled={isPending} options={KIND_OPTIONS} value={kind} onValueChange={state.setKind} />
        {editing === undefined ? (
          <TextField
            autoCapitalize="characters"
            autoComplete="off"
            className="font-mono"
            description="영문, 숫자, 밑줄(_)만 쓰고 숫자로 시작하지 않습니다. 예: VITE_API_URL"
            disabled={isPending}
            label="이름"
            maxLength={128}
            name="name"
            required
            spellCheck={false}
          />
        ) : null}
        {secret ? <SecretValueField editing={editing} isPending={isPending} /> : <PlainValueField editing={editing} isPending={isPending} />}
        <div className="flex flex-wrap gap-2">
          <Button disabled={isPending} type="submit" variant="primary">{submitLabel(isPending, editing)}</Button>
          {editing === undefined ? null : <Button disabled={isPending} type="button" variant="ghost" onClick={() => state.startEditing(undefined)}>취소</Button>}
        </div>
      </form>
    </Panel>
  );
}

function SecretValueField({ editing, isPending }: Readonly<{ editing: EnvironmentVariable | undefined; isPending: boolean }>) {
  const description = editing?.kind === "secret" ? "지금 값은 볼 수 없습니다. 새 값을 넣으면 바뀝니다." : undefined;
  return <TextField autoComplete="new-password" description={description} disabled={isPending} label="값" name="value" required spellCheck={false} type="password" />;
}

function PlainValueField({ editing, isPending }: Readonly<{ editing: EnvironmentVariable | undefined; isPending: boolean }>) {
  const current = editing?.kind === "plain" ? editing.value : null;
  return (
    <TextareaField
      className="font-mono"
      defaultValue={current ?? ""}
      description="여러 줄 값도 그대로 저장됩니다."
      disabled={isPending}
      label="값"
      name="value"
      rows={2}
      spellCheck={false}
    />
  );
}

function submitLabel(isPending: boolean, editing: EnvironmentVariable | undefined): string {
  if (isPending) return "저장 중…";
  return editing === undefined ? "추가" : "값 저장";
}

function DotenvImport({ state }: Readonly<{ state: EnvironmentState }>) {
  const { dotenv, dotenvEntryCount, dotenvProblems, isPending } = state;
  const ready = dotenvEntryCount > 0 && dotenvProblems.length === 0;
  return (
    <Panel description="KEY=value 줄을 붙여넣으면 한 번에 가져옵니다. # 주석과 따옴표, export 접두어를 이해합니다. 붙여넣은 내용은 파일로 저장되지 않습니다." title=".env에서 가져오기">
      <form aria-busy={isPending} className="grid gap-4" onSubmit={(event) => void state.importDotenv(event)}>
        <TextareaField
          className="font-mono"
          description={dotenvEntryCount === 0 ? undefined : `${dotenvEntryCount}개 항목을 찾았습니다.`}
          disabled={isPending}
          error={dotenvProblems.length === 0 ? undefined : dotenvProblems.slice(0, 3).join(" ")}
          label=".env 내용"
          name="dotenv"
          placeholder={"API_URL=https://api.example.com\n# 주석은 건너뜁니다\nFEATURE_FLAG=on"}
          rows={6}
          spellCheck={false}
          value={dotenv}
          onChange={(event) => state.setDotenv(event.target.value)}
        />
        <SwitchField checked={state.importAsSecret} description="켜면 가져오는 값을 모두 시크릿으로 저장합니다." disabled={isPending} label="시크릿으로 저장" onCheckedChange={state.setImportAsSecret} />
        <SwitchField checked={state.overwrite} description="끄면 이미 있는 이름은 그대로 두고 새 이름만 추가합니다." disabled={isPending} label="같은 이름은 덮어쓰기" onCheckedChange={state.setOverwrite} />
        <Button className="justify-self-start" disabled={isPending || !ready} type="submit">{isPending ? "가져오는 중…" : "가져오기"}</Button>
      </form>
    </Panel>
  );
}

function valuePreview(variable: EnvironmentVariable, canEdit: boolean): string {
  if (variable.kind === "secret") return `${MASK} 저장한 값은 다시 볼 수 없습니다`;
  if (!canEdit || variable.value === null) return MASK;
  if (variable.value === "") return "(빈 값)";
  const firstLine = variable.value.split("\n", 1)[0] ?? "";
  const preview = [...firstLine].slice(0, PREVIEW_CHARACTERS).join("");
  return preview.length < variable.value.length ? `${preview}…` : preview;
}
