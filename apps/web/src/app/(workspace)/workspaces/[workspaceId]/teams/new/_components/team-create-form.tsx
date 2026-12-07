"use client";

import { NameAndSlugFields } from "@/app/(workspace)/_components/name-and-slug-fields.tsx";
import { useTeamCreateForm } from "@/app/(workspace)/workspaces/[workspaceId]/teams/new/_hooks/use-team-create-form.ts";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

export function TeamCreateForm({ organizationId, workspaceId }: Readonly<{ organizationId: string; workspaceId: string }>) {
  const { error, handleSubmit, isPending } = useTeamCreateForm(organizationId, workspaceId);
  return (
    <Panel>
      <form aria-busy={isPending} className="grid gap-5" onSubmit={handleSubmit}>
        <NameAndSlugFields
          disabled={isPending}
          nameField="displayName"
          nameLabel="팀 이름"
          namePlaceholder="프론트엔드"
          slugLabel="팀 주소"
          slugPlaceholder="frontend"
        />
        {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">{isPending ? "만드는 중…" : "팀 만들기"}</Button>
      </form>
    </Panel>
  );
}
