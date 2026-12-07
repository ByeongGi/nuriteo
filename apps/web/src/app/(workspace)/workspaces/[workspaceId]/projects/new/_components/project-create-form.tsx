"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";

import { NameAndSlugFields } from "@/app/(workspace)/_components/name-and-slug-fields.tsx";
import { useProjectCreateForm } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_hooks/use-project-create-form.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectTemplatePicker } from "@/projects/_components/project-template-picker.tsx";

export function ProjectCreateForm({ workspace }: Readonly<{ workspace: Workspace }>) {
  const { create, error, isPending, needsReconciliation } = useProjectCreateForm(workspace);
  const listHref = `/workspaces/${encodeURIComponent(workspace.storageScopeId)}`;
  const reconcileAction = needsReconciliation ? <Link className={buttonVariants()} href={listHref}>프로젝트 목록에서 확인</Link> : undefined;
  return (
    <Panel>
      <form aria-busy={isPending} className="grid gap-5" onSubmit={create}>
        <NameAndSlugFields
          disabled={isPending}
          nameField="name"
          nameLabel="프로젝트 이름"
          namePlaceholder="고객 포털"
          slugLabel="프로젝트 주소"
          slugPlaceholder="customer-portal"
        />
        <ProjectTemplatePicker disabled={isPending} />
        {error === undefined ? null : (
          <Feedback action={reconcileAction} tone="error">{error}</Feedback>
        )}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">{isPending ? "만드는 중…" : "프로젝트 만들기"}</Button>
      </form>
    </Panel>
  );
}
