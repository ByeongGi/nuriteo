"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Organization } from "@nuriteo/api-client";

import { useWorkspaceNameForm } from "@/app/(workspace)/workspaces/[workspaceId]/settings/_hooks/use-workspace-name-form.ts";
import { Button } from "@/components/ui/button.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

export function WorkspaceNameForm({ etag, organization }: Readonly<{ etag: string; organization: Organization }>) {
  const { error, isPending, rename, status } = useWorkspaceNameForm(organization.id, etag);
  const w = useMessages().workspacePages;
  return (
    <Panel
      description={formatMessage(w.workspaceSettings.nameDescription, { slug: organization.slug })}
      title={w.workspaceSettings.nameTitle}
    >
      <form aria-busy={isPending} className="grid gap-4" onSubmit={rename}>
        <TextField
          autoComplete="off"
          defaultValue={organization.displayName}
          disabled={isPending}
          key={organization.displayName}
          label={w.workspaceSettings.nameTitle}
          labelHidden
          maxLength={200}
          name="displayName"
          required
        />
        {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
        {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">
          {isPending ? w.common.saving : w.common.saveName}
        </Button>
      </form>
    </Panel>
  );
}
