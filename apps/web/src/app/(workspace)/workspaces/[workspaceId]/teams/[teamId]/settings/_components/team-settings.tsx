"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Team } from "@nuriteo/api-client";

import { useTeamDeletion } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/settings/_hooks/use-team-deletion.ts";
import { useTeamSettingsForm } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/settings/_hooks/use-team-settings-form.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

interface TeamSettingsProps {
  readonly organizationId: string;
  readonly team: Team;
  readonly teamEtag: string;
}

export function TeamNamePanel({ organizationId, team, teamEtag }: TeamSettingsProps) {
  const { error, handleSubmit, isPending, status } = useTeamSettingsForm(organizationId, team, teamEtag);
  const w = useMessages().workspacePages;
  return (
    <Panel
      description={formatMessage(w.teams.settings.nameDescription, { slug: team.slug })}
      title={w.teams.settings.nameTitle}
    >
      <form aria-busy={isPending} className="grid gap-4" onSubmit={handleSubmit}>
        <TextField
          autoComplete="off"
          defaultValue={team.displayName}
          disabled={isPending}
          key={team.displayName}
          label={w.teams.settings.nameLabel}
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

export function TeamDeletionPanel({
  organizationId,
  team,
  teamEtag,
  workspaceId
}: TeamSettingsProps & { readonly workspaceId: string }) {
  const { error, isConfirming, isPending, remove, setIsConfirming } = useTeamDeletion(
    organizationId,
    team,
    teamEtag,
    workspaceId
  );
  const w = useMessages().workspacePages;
  return (
    <Panel description={w.teams.settings.deleteDescription} title={w.teams.settings.deleteTitle} tone="danger">
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      <Button
        className="justify-self-start"
        disabled={isPending}
        variant="danger"
        onClick={() => setIsConfirming(true)}
      >
        {isPending ? w.common.deleting : w.teams.settings.deleteTitle}
      </Button>
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={w.teams.settings.deleteTitle}
        description={w.teams.settings.deleteConfirmDescription}
        open={isConfirming}
        title={formatMessage(w.teams.settings.deleteConfirmTitle, { name: team.displayName })}
        onCancel={() => setIsConfirming(false)}
        onConfirm={() => void remove()}
      />
    </Panel>
  );
}
