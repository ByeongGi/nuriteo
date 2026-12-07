"use client";

import type { PublicPublishedExample, Workspace } from "@nuriteo/api-client";
import Link from "next/link";

import { useForkExampleForm } from "@/app/(public)/examples/_hooks/use-fork-example-form.ts";
import { examplesStyles } from "@/app/(public)/examples/_components/examples.styles.ts";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";

export interface ForkExampleFormProps {
  readonly example: PublicPublishedExample;
  readonly initialWorkspaces?: readonly Workspace[] | undefined;
}

export function ForkExampleForm({ example, initialWorkspaces }: ForkExampleFormProps) {
  const styles = examplesStyles();
  const {
    error,
    fork,
    forkSessionEnded,
    pending,
    selectedScope,
    setSelectedScope,
    status,
    workspaces
  } = useForkExampleForm(example, initialWorkspaces);
  const returnTo = `/examples/${example.publicId}/versions/${example.versionNumber}`;

  if (status === "loading") {
    return <p aria-live="polite" className={styles.text()}>내 워크스페이스를 확인하는 중…</p>;
  }
  if (status === "signed-out") {
    return (
      <>
        <p className={styles.text()}>복제할 워크스페이스를 고르려면 로그인하세요. 로그인하면 이 예제로 돌아옵니다.</p>
        <Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href={signInHref(returnTo)}>로그인하고 복제</Link>
      </>
    );
  }
  if (status === "unavailable") {
    return <SystemStateMessage tone="danger">내 워크스페이스를 불러오지 못했습니다. 페이지를 새로고침해 다시 시도하세요.</SystemStateMessage>;
  }
  if (workspaces?.length === 0) {
    return <p className={styles.text()}>복제할 수 있는 워크스페이스가 없습니다. <Link className="font-medium text-link underline underline-offset-4" href="/workspaces">워크스페이스 보기</Link></p>;
  }

  return (
    <form className={styles.form()} onSubmit={fork} aria-busy={pending}>
      <SelectField
        label="워크스페이스"
        disabled={pending}
        options={(workspaces ?? []).map((workspace) => ({ value: workspace.storageScopeId, label: workspace.displayLabel }))}
        required
        value={selectedScope}
        onValueChange={setSelectedScope}
      />
      <TextField
        label="프로젝트 이름"
        defaultValue={`${example.name} 복제본`}
        disabled={pending}
        maxLength={200}
        name="name"
        required
      />
      <TextField
        label="프로젝트 주소"
        description="영문 소문자, 숫자, 하이픈(-)만 쓸 수 있습니다."
        defaultValue={suggestedSlug(example.name)}
        disabled={pending}
        maxLength={63}
        name="slug"
        pattern="[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?"
        required
      />
      {error === undefined ? null : (
        <SystemStateMessage tone="danger">
          <p>{error}</p>
          {forkSessionEnded && <Link className="w-fit font-medium underline underline-offset-4" href={signInHref(returnTo)}>로그인하고 계속</Link>}
        </SystemStateMessage>
      )}
      <Button disabled={pending || selectedScope === ""} type="submit" variant="primary">
        {pending ? "복제하는 중…" : "워크스페이스로 복제"}
      </Button>
    </form>
  );
}

function suggestedSlug(name: string): string {
  const normalized = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 58)
    .replace(/-+$/gu, "");
  return normalized === "" ? "example-fork" : `${normalized}-fork`;
}
