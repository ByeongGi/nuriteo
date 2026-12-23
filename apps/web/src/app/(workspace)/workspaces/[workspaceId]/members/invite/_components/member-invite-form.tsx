"use client";

import { InvitationLink } from "@/app/(workspace)/workspaces/[workspaceId]/members/_components/invitation-link.tsx";
import { memberRoleOptions } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-role.ts";
import { useMemberInviteForm } from "@/app/(workspace)/workspaces/[workspaceId]/members/invite/_hooks/use-member-invite-form.ts";
import { Button } from "@/components/ui/button.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function MemberInviteForm({ organizationId }: Readonly<{ organizationId: string }>) {
  const { error, handleSubmit, isPending, oneTimeUrl, status } = useMemberInviteForm(organizationId);
  const w = useMessages().workspacePages;
  return (
    <>
      {oneTimeUrl === undefined ? null : <InvitationLink key={oneTimeUrl} url={oneTimeUrl} />}
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      <Panel>
        <form aria-busy={isPending} className="grid gap-5" onSubmit={handleSubmit}>
          <TextField
            autoCapitalize="none"
            autoComplete="off"
            description={w.invite.emailDescription}
            disabled={isPending}
            inputMode="email"
            label={w.invite.emailLabel}
            name="email"
            required
            spellCheck={false}
            type="text"
          />
          <SelectField
            defaultValue="member"
            description={w.roles.help}
            disabled={isPending}
            label={w.invite.roleLabel}
            name="role"
            options={memberRoleOptions(w)}
            required
          />
          {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
          <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">
            {isPending ? w.invite.inviting : w.invite.submit}
          </Button>
        </form>
      </Panel>
    </>
  );
}
