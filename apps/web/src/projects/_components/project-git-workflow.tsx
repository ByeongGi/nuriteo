"use client";

import type { GitBranch, GitProvider, GitPullRequest, GitPullRequestState, GitRemote } from "@nuriteo/api-client";
import type { FormEvent } from "react";

import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { CheckboxField } from "@/components/ui/checkbox.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField, TextField, TextareaField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectChangesView } from "@/projects/_components/project-changes-view.tsx";
import { useProjectGitWorkflow } from "@/projects/_hooks/use-project-git-workflow.ts";
import { changeBaseDescription, changeSummary } from "@/projects/_utils/project-changes.ts";
import { pullRequestNoun } from "@/projects/_utils/project-git.ts";

const PULL_REQUEST_STATE: Readonly<Record<GitPullRequestState, { readonly label: string; readonly tone: "accent" | "neutral" | "success" }>> = {
  closed: { label: "닫힘", tone: "neutral" },
  merged: { label: "병합됨", tone: "success" },
  open: { label: "열림", tone: "accent" }
};

interface Props {
  readonly isPending: boolean;
  readonly projectId: string;
  readonly provider: GitProvider | undefined;
  readonly remote: GitRemote;
  readonly remoteEtag: string | undefined;
  readonly run: (action: () => Promise<string>) => Promise<void>;
  readonly onRemoteChange: (remote: GitRemote, etag: string) => void;
}

/** Changes, branches and pull/merge requests for a Project linked to a repository. */
export function ProjectGitWorkflow({ isPending, onRemoteChange, projectId, provider, remote, remoteEtag, run }: Props) {
  const workflow = useProjectGitWorkflow({ onRemoteChange, projectId, remote, remoteEtag, run });
  const canWrite = provider?.allowsWrite !== false;
  const noun = provider === undefined ? undefined : pullRequestNoun(provider.kind);

  return (
    <>
      <Panel
        actions={<Button disabled={isPending} size="sm" onClick={() => void workflow.loadChanges()}>새로고침</Button>}
        description={workflow.changes === undefined ? "서버 저장본과 마지막으로 맞춘 커밋을 비교합니다." : changeBaseDescription(workflow.changes.base)}
        title="변경 사항"
      >
        {workflow.changesError === undefined ? null : <Feedback tone="error">{workflow.changesError}</Feedback>}
        {workflow.changes === undefined && workflow.changesError === undefined ? <p className="m-0 text-sm text-muted-foreground" role="status">변경 사항을 비교하는 중…</p> : null}
        {workflow.changes !== undefined && (
          <>
            <p className="m-0 text-sm text-foreground" role="status">{changeSummary(workflow.changes.files)}</p>
            <p className="m-0 text-xs text-muted-foreground">Studio에서 서버에 저장한 내용만 비교합니다. 브라우저에만 있는 초안은 먼저 서버에 저장하세요.</p>
            <ProjectChangesView
              emptyText="서버 저장본이 마지막 동기화 커밋과 같습니다."
              files={workflow.changes.files}
              loadFile={workflow.loadFile}
              revert={workflow.changes.base.kind === "git" ? { disabled: isPending, onRevert: workflow.setPendingRevert } : undefined}
              sideLabels={["마지막 동기화 커밋", "서버 저장본"]}
            />
          </>
        )}
      </Panel>

      <BranchesPanel
        branches={workflow.branches}
        canWrite={canWrite}
        error={workflow.branchesError}
        isPending={isPending}
        remote={remote}
        onCreate={workflow.createBranch}
        onRefresh={() => void workflow.loadBranches()}
        onSwitch={workflow.requestSwitch}
      />

      {noun === undefined ? null : (
        <PullRequestPanel
          branches={workflow.branches}
          canWrite={canWrite}
          isPending={isPending}
          noun={noun}
          pullRequests={workflow.pullRequests}
          remote={remote}
          onCreate={workflow.createPullRequest}
        />
      )}

      <ConfirmationDialog
        busy={isPending}
        confirmLabel="변경을 버리고 전환"
        description={`서버 저장본에 커밋하지 않은 변경 ${workflow.uncommittedCount}개가 있습니다. 전환하면 서버 저장본이 ${workflow.pendingSwitch ?? ""} 브랜치의 파일로 바뀝니다. 지금 상태는 버전 기록의 복구 지점에 남으며, 남기려면 먼저 새 브랜치로 커밋하세요.`}
        open={workflow.pendingSwitch !== undefined}
        title={`${workflow.pendingSwitch ?? ""} 브랜치로 전환할까요?`}
        tone="danger"
        onCancel={() => workflow.setPendingSwitch(undefined)}
        onConfirm={() => { if (workflow.pendingSwitch !== undefined) void workflow.switchBranch(workflow.pendingSwitch, true); }}
      />
      <ConfirmationDialog
        busy={isPending}
        confirmLabel="되돌리기"
        description="서버 저장본의 이 파일을 마지막 동기화 커밋 상태로 바꿉니다. 지금 상태는 버전 기록의 복구 지점에 남습니다. Studio에 열린 브라우저 초안은 바뀌지 않습니다."
        open={workflow.pendingRevert !== undefined}
        title={`${workflow.pendingRevert ?? ""} 파일을 되돌릴까요?`}
        tone="danger"
        onCancel={() => workflow.setPendingRevert(undefined)}
        onConfirm={() => { if (workflow.pendingRevert !== undefined) void workflow.revertFile(workflow.pendingRevert); }}
      />
    </>
  );
}

function BranchesPanel({ branches, canWrite, error, isPending, onCreate, onRefresh, onSwitch, remote }: Readonly<{
  branches: readonly GitBranch[] | undefined;
  canWrite: boolean;
  error: string | undefined;
  isPending: boolean;
  remote: GitRemote;
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
  onRefresh: () => void;
  onSwitch: (branch: string) => void;
}>) {
  return (
    <Panel
      actions={<Button disabled={isPending} size="sm" onClick={onRefresh}>새로고침</Button>}
      description="다른 브랜치로 전환하면 서버 저장본이 그 브랜치의 파일로 바뀝니다. 커밋하지 않은 변경이 있으면 먼저 확인을 받습니다."
      title="브랜치"
    >
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      {branches === undefined && error === undefined ? <p className="m-0 text-sm text-muted-foreground" role="status">브랜치를 불러오는 중…</p> : null}
      <BranchList branches={branches} isPending={isPending} remote={remote} onSwitch={onSwitch} />
      {canWrite ? (
        <form aria-busy={isPending} className="grid gap-3" onSubmit={onCreate}>
          <TextField autoCapitalize="none" autoComplete="off" description={`${remote.branch} 브랜치의 마지막 동기화 커밋에서 새 브랜치를 만듭니다.`} disabled={isPending} label="새 브랜치 이름" maxLength={255} name="name" placeholder="feature/login" required spellCheck={false} />
          <CheckboxField defaultChecked disabled={isPending} label="만든 뒤 이 브랜치에 연결" name="checkout" />
          <Button className="justify-self-start" disabled={isPending} type="submit">브랜치 만들기</Button>
        </form>
      ) : null}
    </Panel>
  );
}

function BranchList({ branches, isPending, onSwitch, remote }: Readonly<{
  branches: readonly GitBranch[] | undefined;
  isPending: boolean;
  remote: GitRemote;
  onSwitch: (branch: string) => void;
}>) {
  if (branches === undefined) return null;
  if (branches.length === 0) return <EmptyState title="브랜치가 없습니다">원격 저장소에서 브랜치를 찾지 못했습니다.</EmptyState>;
  return (
    <ul aria-label="원격 브랜치" className="m-0 grid max-h-64 list-none overflow-y-auto rounded-md border border-muted-border p-0">
      {branches.map((branch) => {
        const linked = branch.name === remote.branch;
        return (
          <li className="flex min-h-12 items-center justify-between gap-3 px-3 py-2 [&+&]:border-t [&+&]:border-muted-border" key={branch.name}>
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-mono text-sm" title={branch.name}>{branch.name}</span>
              {linked && <Badge size="sm" tone="success" variant="status">연결됨</Badge>}
            </span>
            <span className="flex shrink-0 items-center gap-3">
              <span className="font-mono text-xs text-muted-foreground">{branch.headSha.slice(0, 7)}</span>
              {!linked && <Button disabled={isPending} size="sm" onClick={() => onSwitch(branch.name)}>전환</Button>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function PullRequestPanel({ branches, canWrite, isPending, noun, onCreate, pullRequests, remote }: Readonly<{
  branches: readonly GitBranch[] | undefined;
  canWrite: boolean;
  isPending: boolean;
  noun: string;
  pullRequests: readonly GitPullRequest[];
  remote: GitRemote;
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const targets = (branches ?? []).filter((branch) => branch.name !== remote.branch);
  const defaultTarget = targets.find((branch) => branch.name === "main" || branch.name === "master")?.name ?? targets[0]?.name ?? "";
  return (
    <Panel description={`${remote.branch} 브랜치에 반영한 커밋으로 ${noun}를 엽니다. 내 Git 계정 토큰으로 요청합니다.`} title={noun}>
      {pullRequests.length === 0 ? null : (
        <ul aria-label={`${noun} 목록`} className="m-0 grid list-none rounded-md border border-muted-border p-0">
          {pullRequests.map((request) => (
            <li className="flex min-h-14 items-center justify-between gap-3 px-3 py-2 [&+&]:border-t [&+&]:border-muted-border" key={request.id}>
              <span className="grid min-w-0 gap-0.5">
                <a className="truncate text-sm font-semibold text-link hover:underline" href={request.webUrl} rel="noopener noreferrer" target="_blank">#{request.number} {request.title}</a>
                <span className="truncate font-mono text-xs text-muted-foreground">{request.sourceBranch} → {request.targetBranch}</span>
              </span>
              <Badge size="sm" tone={PULL_REQUEST_STATE[request.state].tone} variant="status">{PULL_REQUEST_STATE[request.state].label}</Badge>
            </li>
          ))}
        </ul>
      )}
      <PullRequestForm canWrite={canWrite} defaultTarget={defaultTarget} isPending={isPending} noun={noun} remoteBranch={remote.branch} targets={targets} onCreate={onCreate} />
    </Panel>
  );
}

function PullRequestForm({ canWrite, defaultTarget, isPending, noun, onCreate, remoteBranch, targets }: Readonly<{
  canWrite: boolean;
  defaultTarget: string;
  isPending: boolean;
  noun: string;
  remoteBranch: string;
  targets: readonly GitBranch[];
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  if (!canWrite) return <p className="m-0 text-sm text-muted-foreground">이 Git 서비스는 읽기 전용으로 등록되어 있어 {noun}를 열 수 없습니다.</p>;
  if (targets.length === 0) return <p className="m-0 text-sm text-muted-foreground">합칠 대상이 될 다른 브랜치가 없습니다. 먼저 브랜치를 만들어 커밋을 반영하세요.</p>;
  return (
    <form aria-busy={isPending} className="grid gap-4" key={`${remoteBranch}:${defaultTarget}`} onSubmit={onCreate}>
      <SelectField defaultValue={defaultTarget} disabled={isPending} label="합칠 대상 브랜치" name="targetBranch" options={targets.map((branch) => ({ label: branch.name, value: branch.name }))} required />
      <TextField autoComplete="off" disabled={isPending} label="제목" maxLength={256} name="title" required />
      <TextareaField disabled={isPending} label="설명" maxLength={60_000} name="body" />
      <Button className="justify-self-start" disabled={isPending} type="submit">{noun} 열기</Button>
    </form>
  );
}
