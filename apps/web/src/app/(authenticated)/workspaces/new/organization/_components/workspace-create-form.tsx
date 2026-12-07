"use client";

import { useWorkspaceCreateForm } from "@/app/(authenticated)/workspaces/new/organization/_hooks/use-workspace-create-form.ts";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { NameAndSlugFields } from "@/app/(workspace)/_components/name-and-slug-fields.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";

export function WorkspaceCreateForm() {
  const { create, error, isPending } = useWorkspaceCreateForm();
  return (
    <Panel>
      <form aria-busy={isPending} className="grid gap-5" onSubmit={create}>
        <NameAndSlugFields
          disabled={isPending}
          nameField="displayName"
          nameLabel="워크스페이스 이름"
          namePlaceholder="누리터 팀"
          slugLabel="워크스페이스 주소"
          slugPlaceholder="nuriteo-team"
        />
        {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">{isPending ? "만드는 중…" : "워크스페이스 만들기"}</Button>
      </form>
    </Panel>
  );
}
