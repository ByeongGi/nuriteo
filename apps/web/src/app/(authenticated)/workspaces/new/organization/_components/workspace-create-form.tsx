"use client";

import { useWorkspaceCreateForm } from "@/app/(authenticated)/workspaces/new/organization/_hooks/use-workspace-create-form.ts";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { NameAndSlugFields } from "@/app/(workspace)/_components/name-and-slug-fields.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { useMessages } from "@/i18n/i18n-provider.tsx";

export function WorkspaceCreateForm() {
  const m = useMessages().accountPages.workspaceCreate;
  const { create, error, isPending } = useWorkspaceCreateForm();
  return (
    <Panel>
      <form aria-busy={isPending} className="grid gap-5" onSubmit={create}>
        <NameAndSlugFields
          disabled={isPending}
          nameField="displayName"
          nameLabel={m.nameLabel}
          namePlaceholder={m.namePlaceholder}
          slugLabel={m.slugLabel}
          slugPlaceholder="nuriteo-team"
        />
        {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">
          {isPending ? m.creating : m.create}
        </Button>
      </form>
    </Panel>
  );
}
