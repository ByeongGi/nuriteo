"use client";

import type { Organization } from "@nuriteo/api-client";

import { useWorkspaceNameForm } from "@/app/(workspace)/workspaces/[workspaceId]/settings/_hooks/use-workspace-name-form.ts";
import { Button } from "@/components/ui/button.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

export function WorkspaceNameForm({ etag, organization }: Readonly<{ etag: string; organization: Organization }>) {
  const { error, isPending, rename, status } = useWorkspaceNameForm(organization.id, etag);
  return (
    <Panel description={`모든 멤버에게 이 이름으로 보입니다. 워크스페이스 주소(${organization.slug})는 바꿀 수 없습니다.`} title="워크스페이스 이름">
      <form aria-busy={isPending} className="grid gap-4" onSubmit={rename}>
        <TextField autoComplete="off" defaultValue={organization.displayName} disabled={isPending} key={organization.displayName} label="워크스페이스 이름" labelHidden maxLength={200} name="displayName" required />
        {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
        {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">{isPending ? "저장 중…" : "이름 저장"}</Button>
      </form>
    </Panel>
  );
}
