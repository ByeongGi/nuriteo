"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";

import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { useDuplicateProjectForm } from "@/projects/_hooks/use-duplicate-project-form.ts";
import { suggestedDuplicateName, suggestedDuplicateSlug, type DuplicateSource } from "@/projects/_utils/project-duplicate.ts";

const textClass = "m-0 text-sm leading-relaxed text-muted-foreground [word-break:keep-all]";

export interface DuplicateProjectFormProps {
  readonly initialWorkspaces?: readonly Workspace[] | undefined;
  /** Where to come back after signing in. */
  readonly returnTo: string;
  readonly source: DuplicateSource;
  readonly sourceName: string;
  readonly sourceSlug?: string;
}

export function DuplicateProjectForm({ initialWorkspaces, returnTo, source, sourceName, sourceSlug }: DuplicateProjectFormProps) {
  const { duplicate, error, pending, selectedScope, sessionEnded, setSelectedScope, status, workspaces } =
    useDuplicateProjectForm(source, initialWorkspaces);

  if (status === "loading") {
    return <p aria-live="polite" className={textClass}>내 워크스페이스를 확인하는 중…</p>;
  }
  if (status === "signed-out") {
    return (
      <div className="grid gap-3">
        <p className={textClass}>복제할 워크스페이스를 고르려면 로그인하세요. 로그인하면 이 화면으로 돌아옵니다.</p>
        <Link className={buttonVariants({ className: "w-fit no-underline", variant: "primary" })} href={signInHref(returnTo)}>로그인하고 복제</Link>
      </div>
    );
  }
  if (status === "unavailable") {
    return <SystemStateMessage tone="danger">내 워크스페이스를 불러오지 못했습니다. 페이지를 새로고침해 다시 시도하세요.</SystemStateMessage>;
  }
  if (workspaces?.length === 0) {
    return <p className={textClass}>복제할 수 있는 워크스페이스가 없습니다.</p>;
  }

  return (
    <form aria-busy={pending} className="grid min-w-0 gap-4" onSubmit={duplicate}>
      <SelectField
        disabled={pending}
        label="워크스페이스"
        onValueChange={setSelectedScope}
        options={(workspaces ?? []).map((workspace) => ({ value: workspace.storageScopeId, label: workspace.displayLabel }))}
        required
        value={selectedScope}
      />
      <TextField defaultValue={suggestedDuplicateName(sourceName)} disabled={pending} label="프로젝트 이름" maxLength={200} name="name" required />
      <TextField
        defaultValue={suggestedDuplicateSlug(sourceSlug ?? sourceName)}
        description="영문 소문자, 숫자, 하이픈(-)만 쓸 수 있습니다."
        disabled={pending}
        label="프로젝트 주소"
        maxLength={63}
        name="slug"
        pattern="[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?"
        required
      />
      <p className={textClass}>마지막으로 저장한 파일과 템플릿만 복사됩니다. 멤버, 권한, 토큰, Git 연결, 공유 링크는 복사되지 않습니다.</p>
      {error === undefined ? null : <DuplicateFailure message={error} returnTo={returnTo} sessionEnded={sessionEnded} />}
      <Button className="justify-self-start" disabled={pending || selectedScope === ""} type="submit" variant="primary">
        {pending ? "복제하는 중…" : "복제해서 열기"}
      </Button>
    </form>
  );
}

function DuplicateFailure({ message, returnTo, sessionEnded }: Readonly<{ message: string; returnTo: string; sessionEnded: boolean }>) {
  const signIn = sessionEnded
    ? <Link className="w-fit font-medium underline underline-offset-4" href={signInHref(returnTo)}>로그인하고 계속</Link>
    : null;
  return (
    <SystemStateMessage tone="danger">
      <p>{message}</p>
      {signIn}
    </SystemStateMessage>
  );
}
