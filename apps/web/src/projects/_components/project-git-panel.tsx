"use client";

import type { GitConnection, GitProvider, Project } from "@nuriteo/api-client";
import type { FormEvent } from "react";

import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { CollapsibleContent, CollapsibleIndicator, CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectGitWorkflow } from "@/projects/_components/project-git-workflow.tsx";
import { useProjectGitPanel } from "@/projects/_hooks/use-project-git-panel.ts";

const TOKEN_HELP = "Git 서비스에서 발급한 토큰을 입력하세요. 서버에만 보관되고 다시 표시되지 않습니다.";

/** Walks through one step at a time: connect an account, import a repository, then keep it in sync. */
export function ProjectGitPanel({ project }: Readonly<{ project: Project }>) {
  const git = useProjectGitPanel(project);
  const { connections, feedback, isPending, loading, providers, remote } = git;

  if (loading) return <Panel><p aria-live="polite" className="m-0 text-sm text-muted-foreground">Git 연결을 불러오는 중…</p></Panel>;

  const hasConnection = connections.length > 0;
  const feedbackTone = feedback?.error === true ? "error" : "success";
  const feedbackNotice = feedback === undefined ? null : <Feedback tone={feedbackTone}>{feedback.text}</Feedback>;
  if (!git.isLoaded) return feedbackNotice;

  return (
    <>
      {feedbackNotice}
      {providers.length === 0 && !hasConnection ? (
        <Panel><EmptyState title="연결할 수 있는 Git 서비스가 없습니다">관리자가 관리자 콘솔에서 Git 서비스를 등록하면 여기에서 저장소를 연결할 수 있습니다.</EmptyState></Panel>
      ) : null}
      {remote !== undefined && (
        <>
          <Panel
            actions={<Button disabled={isPending} onClick={() => void git.pull()}>변경사항 가져오기</Button>}
            description={`${remote.branch} 브랜치 · ${git.activeProvider?.displayName ?? "등록된 Git 서비스"}`}
            title="연결된 저장소"
          >
            <p className="m-0 break-all text-sm text-foreground">{remote.repositoryUrl}</p>
            <p className="m-0 text-xs text-muted-foreground">마지막으로 맞춘 커밋 {remote.remoteHeadSha.slice(0, 12)}</p>
          </Panel>
          <Panel description={`서버에 저장된 프로젝트 파일을 커밋해 ${remote.branch} 브랜치로 보냅니다.`} title="저장소에 반영">
            {git.activeProvider?.allowsWrite === false ? (
              <p className="m-0 text-sm text-muted-foreground">이 Git 서비스는 읽기 전용으로 등록되어 있어 변경사항을 보낼 수 없습니다.</p>
            ) : (
              <form aria-busy={isPending} className="grid gap-4" key={remote.branch} onSubmit={git.push}>
                <TextField autoComplete="off" disabled={isPending} label="커밋 메시지" maxLength={10_240} name="commitMessage" required />
                <TextField
                  autoCapitalize="none"
                  autoComplete="off"
                  defaultValue={remote.branch}
                  description="다른 이름을 적으면 그 브랜치(없으면 새로 만듦)로 커밋하고, 이 프로젝트도 그 브랜치에 연결합니다."
                  disabled={isPending}
                  label="반영할 브랜치"
                  maxLength={255}
                  name="branch"
                  required
                  spellCheck={false}
                />
                <Button className="justify-self-start" disabled={isPending} type="submit">커밋하고 반영</Button>
              </form>
            )}
          </Panel>
          <ProjectGitWorkflow
            isPending={isPending}
            projectId={project.id}
            provider={git.activeProvider}
            remote={remote}
            remoteEtag={git.remoteEtag}
            run={git.run}
            onRemoteChange={git.updateRemote}
          />
        </>
      )}
      {hasConnection && remote === undefined ? (
        <Panel description="저장소의 파일이 이 프로젝트의 최신 서버 저장본이 됩니다." title="저장소 가져오기">
          <form aria-busy={isPending} className="grid gap-4" onSubmit={git.importRepository}>
            <TextField disabled={isPending} inputMode="url" label="HTTPS 저장소 URL" name="repositoryUrl" placeholder="https://git.example.com/team/project.git" required type="url" />
            <TextField autoCapitalize="none" autoComplete="off" defaultValue="main" disabled={isPending} label="브랜치" maxLength={255} name="branch" required spellCheck={false} />
            <Button className="justify-self-start" disabled={isPending} type="submit">저장소 가져오기</Button>
          </form>
        </Panel>
      ) : null}
      {hasConnection ? (
        <Panel description="내 누리터 계정에 저장된 Git 토큰입니다." title="연결된 Git 계정">
          {connections.map((connection) => (
            <ConnectionSettings
              connection={connection}
              isPending={isPending}
              isUsedByRemote={remote?.providerId === connection.providerId}
              key={connection.id}
              name={providers.find((provider) => provider.id === connection.providerId)?.displayName ?? "사용할 수 없는 Git 서비스"}
              onDisconnect={() => git.setPendingDisconnect(connection)}
              onRotate={(event) => void git.rotate(event, connection)}
            />
          ))}
        </Panel>
      ) : null}
      {git.availableProviders.length > 0 ? (
        <ConnectProvider hasConnection={hasConnection} isPending={isPending} providers={git.availableProviders} onSubmit={git.connect} />
      ) : null}
      <ConfirmationDialog
        busy={isPending}
        confirmLabel="연결 해제"
        description="저장된 토큰을 서버에서 지웁니다. 다시 연결하려면 토큰을 새로 입력해야 합니다."
        open={git.pendingDisconnect !== undefined}
        title="Git 계정 연결을 해제할까요?"
        onCancel={() => git.setPendingDisconnect(undefined)}
        onConfirm={() => void git.disconnect()}
      />
    </>
  );
}

function ConnectProvider({ hasConnection, isPending, onSubmit, providers }: Readonly<{
  hasConnection: boolean;
  isPending: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  providers: readonly GitProvider[];
}>) {
  return (
    <Panel description={hasConnection ? undefined : "계정을 연결하면 다음 단계에서 저장소를 가져올 수 있습니다."} title={hasConnection ? "다른 Git 계정 연결" : "Git 계정 연결"}>
      <form aria-busy={isPending} className="grid gap-4" onSubmit={onSubmit}>
        <SelectField
          disabled={isPending}
          label="Git 서비스"
          name="providerId"
          options={providers.map((provider) => ({ value: provider.id, label: `${provider.displayName} · ${provider.host}` }))}
          placeholder="Git 서비스 선택"
          required
        />
        <TextField autoComplete="off" description={TOKEN_HELP} disabled={isPending} label="개인 액세스 토큰" maxLength={61_440} name="token" required type="password" />
        <Button className="justify-self-start" disabled={isPending} type="submit">계정 연결</Button>
      </form>
    </Panel>
  );
}

function ConnectionSettings({ connection, isPending, isUsedByRemote, name, onDisconnect, onRotate }: Readonly<{
  connection: GitConnection;
  isPending: boolean;
  isUsedByRemote: boolean;
  name: string;
  onDisconnect: () => void;
  onRotate: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  return (
    <CollapsibleRoot className="rounded-none border-0">
      <CollapsibleTrigger className="px-0">
        <span className="flex flex-wrap items-center gap-2">{name}{isUsedByRemote ? <Badge size="sm" tone="success" variant="status">이 프로젝트에서 사용 중</Badge> : null}</span>
        <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">토큰 관리<CollapsibleIndicator /></span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <CollapsibleContent className="grid gap-4 border-0 px-0.5">
          <form className="grid gap-3" onSubmit={onRotate}>
            <TextField autoComplete="off" description={TOKEN_HELP} disabled={isPending} id={`git-token-${connection.id}`} label={`${name} 새 토큰`} maxLength={61_440} name="token" required type="password" />
            <Button className="justify-self-start" disabled={isPending} type="submit">토큰 교체</Button>
          </form>
          {isUsedByRemote
            ? <p className="m-0 text-sm">연결된 저장소가 이 계정을 사용하고 있어 연결을 해제할 수 없습니다.</p>
            : <Button className="justify-self-start" disabled={isPending} variant="ghost" onClick={onDisconnect}>연결 해제</Button>}
        </CollapsibleContent>
      </CollapsiblePanel>
    </CollapsibleRoot>
  );
}
