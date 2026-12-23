"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { NameAndSlugFields } from "@/app/(workspace)/_components/name-and-slug-fields.tsx";
import { useTeamCreateForm } from "@/app/(workspace)/workspaces/[workspaceId]/teams/new/_hooks/use-team-create-form.ts";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

export function TeamCreateForm({
  organizationId,
  workspaceId
}: Readonly<{ organizationId: string; workspaceId: string }>) {
  const { error, handleSubmit, isPending } = useTeamCreateForm(organizationId, workspaceId);
  const w = useMessages().workspacePages;
  return (
    <Panel>
      <form aria-busy={isPending} className="grid gap-5" onSubmit={handleSubmit}>
        <NameAndSlugFields
          disabled={isPending}
          nameField="displayName"
          nameLabel={w.teams.create.nameLabel}
          namePlaceholder={w.teams.create.namePlaceholder}
          slugLabel={w.teams.create.slugLabel}
          slugPlaceholder="frontend"
        />
        {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">
          {isPending ? w.common.creating : w.teams.create.submit}
        </Button>
      </form>
    </Panel>
  );
}
