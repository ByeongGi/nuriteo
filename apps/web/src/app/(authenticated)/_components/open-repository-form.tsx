"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";

import { useOpenRepositoryForm } from "@/app/(authenticated)/_hooks/use-open-repository-form.ts";
import { repositoryName, repositoryRoutePath, suggestedProjectSlug } from "@/app/(authenticated)/_utils/repository-route.ts";
import type { RepositoryRoute } from "@/app/(authenticated)/_utils/repository-route.ts";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";

const HOST_LABELS = { github: "GitHub", gitlab: "GitLab" } as const;

/** Confirms the destination before a repository URL becomes a new Project. */
export function OpenRepositoryForm({ route, workspaces }: Readonly<{ route: RepositoryRoute; workspaces: readonly Workspace[] }>) {
  const { error, open, pending, selectedScope, sessionEnded, setSelectedScope } = useOpenRepositoryForm(route, workspaces);
  const name = repositoryName(route);

  return (
    <Panel
      title="저장소로 새 프로젝트 만들기"
      description="저장소 내용을 가져와 새 프로젝트를 만든 뒤 스튜디오를 엽니다. 원래 저장소는 바뀌지 않습니다."
    >
      <RepositorySummary route={route} />
      {workspaces.length === 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          프로젝트를 만들 수 있는 워크스페이스가 없습니다. <Link className="font-medium text-link underline underline-offset-4" href="/workspaces">워크스페이스 보기</Link>
        </p>
      )}
      {workspaces.length > 0 && (
        <form className="grid gap-4" onSubmit={open} aria-busy={pending}>
          <SelectField
            label="워크스페이스"
            disabled={pending}
            options={workspaces.map((workspace) => ({ value: workspace.storageScopeId, label: workspace.displayLabel }))}
            required
            value={selectedScope}
            onValueChange={setSelectedScope}
          />
          <TextField label="프로젝트 이름" defaultValue={name} disabled={pending} maxLength={200} name="name" required />
          <TextField
            label="프로젝트 주소"
            description="영문 소문자, 숫자, 하이픈(-)만 쓸 수 있습니다."
            defaultValue={suggestedProjectSlug(name)}
            disabled={pending}
            maxLength={63}
            name="slug"
            pattern="[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?"
            required
          />
          {error !== undefined && (
            <SystemStateMessage tone="danger">
              <p>{error}</p>
              {sessionEnded && <Link className="w-fit font-medium underline underline-offset-4" href={signInHref(repositoryRoutePath(route))}>로그인하고 계속</Link>}
            </SystemStateMessage>
          )}
          <Button disabled={pending || selectedScope === ""} type="submit" variant="primary">
            {pending ? "저장소를 가져오는 중…" : "프로젝트 만들고 열기"}
          </Button>
        </form>
      )}
    </Panel>
  );
}

function RepositorySummary({ route }: Readonly<{ route: RepositoryRoute }>) {
  return (
    <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
      <dt className="text-muted-foreground">저장소</dt>
      <dd className="m-0 break-all font-medium text-foreground">{HOST_LABELS[route.host]} · {route.repository}</dd>
      <dt className="text-muted-foreground">브랜치·경로</dt>
      <dd className="m-0 break-all text-foreground">{route.treePath ?? "기본 브랜치 전체"}</dd>
    </dl>
  );
}
