"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";
import { useState } from "react";

import { NameAndSlugFields } from "@/app/(workspace)/_components/name-and-slug-fields.tsx";
import { useProjectCreateForm } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_hooks/use-project-create-form.ts";
import type { ProjectSource } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_schema/project-create.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { RadioCardGroup } from "@/components/ui/radio-group.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectTemplatePicker } from "@/projects/_components/project-template-picker.tsx";
import { ProjectZipImportField } from "@/projects/_components/project-zip-import-field.tsx";

const SOURCE_OPTIONS = [
  { description: "준비된 시작 템플릿으로 새 프로젝트를 만듭니다.", label: "템플릿으로 시작", value: "template" },
  { description: "내 컴퓨터의 프로젝트를 zip 파일로 가져옵니다.", label: "zip 파일 가져오기", value: "zip" }
] as const;

const PENDING_LABELS = {
  creating: "만드는 중…",
  uploading: "파일을 올리는 중…"
} as const;

export function ProjectCreateForm({ initialSource = "template", virtualKernel, workspace }: Readonly<{ initialSource?: ProjectSource; virtualKernel: boolean; workspace: Workspace }>) {
  const [source, setSource] = useState<ProjectSource>(initialSource);
  const { create, createdHref, error, isPending, needsReconciliation, phase } = useProjectCreateForm(workspace);
  const listHref = `/workspaces/${encodeURIComponent(workspace.storageScopeId)}`;
  const reconcileAction = needsReconciliation ? <Link className={buttonVariants()} href={listHref}>프로젝트 목록에서 확인</Link> : undefined;
  const recoveryAction = createdHref === undefined ? reconcileAction : <Link className={buttonVariants()} href={createdHref}>만든 프로젝트 열기</Link>;
  return (
    <Panel>
      <form aria-busy={isPending} className="grid gap-5" onSubmit={(event) => void create(event, source)}>
        <NameAndSlugFields
          disabled={isPending}
          nameField="name"
          nameLabel="프로젝트 이름"
          namePlaceholder="고객 포털"
          slugLabel="프로젝트 주소"
          slugPlaceholder="customer-portal"
        />
        <RadioCardGroup disabled={isPending} label="시작 방식" layout="columns" name="source" options={SOURCE_OPTIONS} value={source} onValueChange={setSource} />
        {source === "zip" ? <ProjectZipImportField disabled={isPending} /> : <ProjectTemplatePicker disabled={isPending} virtualKernel={virtualKernel} />}
        {error === undefined ? null : (
          <Feedback action={recoveryAction} tone="error">{error}</Feedback>
        )}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">{isPending ? PENDING_LABELS[phase] : "프로젝트 만들기"}</Button>
      </form>
    </Panel>
  );
}
