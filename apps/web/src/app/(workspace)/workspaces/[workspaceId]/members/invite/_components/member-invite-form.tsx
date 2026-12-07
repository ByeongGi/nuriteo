"use client";

import { InvitationLink } from "@/app/(workspace)/workspaces/[workspaceId]/members/_components/invitation-link.tsx";
import { MEMBER_ROLE_HELP, MEMBER_ROLE_OPTIONS } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-role.ts";
import { useMemberInviteForm } from "@/app/(workspace)/workspaces/[workspaceId]/members/invite/_hooks/use-member-invite-form.ts";
import { Button } from "@/components/ui/button.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

export function MemberInviteForm({ organizationId }: Readonly<{ organizationId: string }>) {
  const { error, handleSubmit, isPending, oneTimeUrl, status } = useMemberInviteForm(organizationId);
  return (
    <>
      {oneTimeUrl === undefined ? null : <InvitationLink key={oneTimeUrl} url={oneTimeUrl} />}
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      <Panel>
        <form aria-busy={isPending} className="grid gap-5" onSubmit={handleSubmit}>
          <TextField
            autoCapitalize="none"
            autoComplete="off"
            description="초대할 사람이 누리터 로그인에 쓰는 이메일을 입력하세요. 계정이 없으면 초대할 수 없습니다."
            disabled={isPending}
            inputMode="email"
            label="초대할 이메일"
            name="email"
            required
            spellCheck={false}
            type="text"
          />
          <SelectField defaultValue="member" description={MEMBER_ROLE_HELP} disabled={isPending} label="역할" name="role" options={MEMBER_ROLE_OPTIONS} required />
          {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
          <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">{isPending ? "초대하는 중…" : "초대하기"}</Button>
        </form>
      </Panel>
    </>
  );
}
