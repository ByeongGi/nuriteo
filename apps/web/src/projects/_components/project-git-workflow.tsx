"use client";

import type { GitBranch, GitProvider, GitPullRequest, GitPullRequestState, GitRemote } from "@nuriteo/api-client";
import type { FormEvent } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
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

/** Badge tone per state; the label is `gitWorkflow.pullRequests[state]`. */
const PULL_REQUEST_TONE: Readonly<Record<GitPullRequestState, "accent" | "neutral" | "success">> = {
  closed: "neutral",
  merged: "success",
  open: "accent"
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
  const t = useMessages();
  const c = useMessages().gitWorkflow.changes;
  const workflow = useProjectGitWorkflow({ onRemoteChange, projectId, remote, remoteEtag, run });
  const canWrite = provider?.allowsWrite !== false;
  const noun = provider === undefined ? undefined : pullRequestNoun(provider.kind);

  return (
    <>
      <Panel
        actions={
          <Button disabled={isPending} size="sm" onClick={() => void workflow.loadChanges()}>
            {c.refresh}
          </Button>
        }
        description={workflow.changes === undefined ? c.baseFallback : changeBaseDescription(workflow.changes.base, t)}
        title={c.title}
      >
        {workflow.changesError === undefined ? null : <Feedback tone="error">{workflow.changesError}</Feedback>}
        {workflow.changes === undefined && workflow.changesError === undefined ? (
          <p className="m-0 text-sm text-muted-foreground" role="status">
            {c.comparing}
          </p>
        ) : null}
        {workflow.changes !== undefined && (
          <>
            <p className="m-0 text-sm text-foreground" role="status">
              {changeSummary(workflow.changes.files, t)}
            </p>
            <p className="m-0 text-xs text-muted-foreground">{c.savedOnly}</p>
            <ProjectChangesView
              emptyText={c.empty}
              files={workflow.changes.files}
              loadFile={workflow.loadFile}
              revert={
                workflow.changes.base.kind === "git"
                  ? { disabled: isPending, onRevert: workflow.setPendingRevert }
                  : undefined
              }
              sideLabels={[c.lastSyncedCommit, c.serverSave]}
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
        confirmLabel={c.switchConfirm}
        description={formatMessage(c.switchDescription, {
          branch: workflow.pendingSwitch ?? "",
          count: workflow.uncommittedCount
        })}
        open={workflow.pendingSwitch !== undefined}
        title={formatMessage(c.switchTitle, { branch: workflow.pendingSwitch ?? "" })}
        tone="danger"
        onCancel={() => workflow.setPendingSwitch(undefined)}
        onConfirm={() => {
          if (workflow.pendingSwitch !== undefined) void workflow.switchBranch(workflow.pendingSwitch, true);
        }}
      />
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={c.revertConfirm}
        description={c.revertDescription}
        open={workflow.pendingRevert !== undefined}
        title={formatMessage(c.revertTitle, { path: workflow.pendingRevert ?? "" })}
        tone="danger"
        onCancel={() => workflow.setPendingRevert(undefined)}
        onConfirm={() => {
          if (workflow.pendingRevert !== undefined) void workflow.revertFile(workflow.pendingRevert);
        }}
      />
    </>
  );
}

function BranchesPanel({
  branches,
  canWrite,
  error,
  isPending,
  onCreate,
  onRefresh,
  onSwitch,
  remote
}: Readonly<{
  branches: readonly GitBranch[] | undefined;
  canWrite: boolean;
  error: string | undefined;
  isPending: boolean;
  remote: GitRemote;
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
  onRefresh: () => void;
  onSwitch: (branch: string) => void;
}>) {
  const t = useMessages();
  const b = useMessages().gitWorkflow.branches;
  return (
    <Panel
      actions={
        <Button disabled={isPending} size="sm" onClick={onRefresh}>
          {t.gitWorkflow.changes.refresh}
        </Button>
      }
      description={b.description}
      title={b.title}
    >
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      {branches === undefined && error === undefined ? (
        <p className="m-0 text-sm text-muted-foreground" role="status">
          {b.loading}
        </p>
      ) : null}
      <BranchList branches={branches} isPending={isPending} remote={remote} onSwitch={onSwitch} />
      {canWrite ? (
        <form aria-busy={isPending} className="grid gap-3" onSubmit={onCreate}>
          <TextField
            autoCapitalize="none"
            autoComplete="off"
            description={formatMessage(b.newBranchDescription, { branch: remote.branch })}
            disabled={isPending}
            label={b.newBranchName}
            maxLength={255}
            name="name"
            placeholder="feature/login"
            required
            spellCheck={false}
          />
          <CheckboxField defaultChecked disabled={isPending} label={b.checkout} name="checkout" />
          <Button className="justify-self-start" disabled={isPending} type="submit">
            {b.create}
          </Button>
        </form>
      ) : null}
    </Panel>
  );
}

function BranchList({
  branches,
  isPending,
  onSwitch,
  remote
}: Readonly<{
  branches: readonly GitBranch[] | undefined;
  isPending: boolean;
  remote: GitRemote;
  onSwitch: (branch: string) => void;
}>) {
  const b = useMessages().gitWorkflow.branches;
  if (branches === undefined) return null;
  if (branches.length === 0) return <EmptyState title={b.emptyTitle}>{b.emptyBody}</EmptyState>;
  return (
    <ul
      aria-label={b.listLabel}
      className="m-0 grid max-h-64 list-none overflow-y-auto rounded-md border border-muted-border p-0"
    >
      {branches.map((branch) => {
        const linked = branch.name === remote.branch;
        return (
          <li
            className="flex min-h-12 items-center justify-between gap-3 px-3 py-2 [&+&]:border-t [&+&]:border-muted-border"
            key={branch.name}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-mono text-sm" title={branch.name}>
                {branch.name}
              </span>
              {linked && (
                <Badge size="sm" tone="success" variant="status">
                  {b.linked}
                </Badge>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-3">
              <span className="font-mono text-xs text-muted-foreground">{branch.headSha.slice(0, 7)}</span>
              {!linked && (
                <Button disabled={isPending} size="sm" onClick={() => onSwitch(branch.name)}>
                  {b.switch}
                </Button>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function PullRequestPanel({
  branches,
  canWrite,
  isPending,
  noun,
  onCreate,
  pullRequests,
  remote
}: Readonly<{
  branches: readonly GitBranch[] | undefined;
  canWrite: boolean;
  isPending: boolean;
  noun: string;
  pullRequests: readonly GitPullRequest[];
  remote: GitRemote;
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const p = useMessages().gitWorkflow.pullRequests;
  const targets = (branches ?? []).filter((branch) => branch.name !== remote.branch);
  const defaultTarget =
    targets.find((branch) => branch.name === "main" || branch.name === "master")?.name ?? targets[0]?.name ?? "";
  return (
    <Panel description={formatMessage(p.description, { branch: remote.branch, noun })} title={noun}>
      {pullRequests.length === 0 ? null : (
        <ul
          aria-label={formatMessage(p.listLabel, { noun })}
          className="m-0 grid list-none rounded-md border border-muted-border p-0"
        >
          {pullRequests.map((request) => (
            <li
              className="flex min-h-14 items-center justify-between gap-3 px-3 py-2 [&+&]:border-t [&+&]:border-muted-border"
              key={request.id}
            >
              <span className="grid min-w-0 gap-0.5">
                <a
                  className="truncate text-sm font-semibold text-link hover:underline"
                  href={request.webUrl}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  #{request.number} {request.title}
                </a>
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {request.sourceBranch} → {request.targetBranch}
                </span>
              </span>
              <Badge size="sm" tone={PULL_REQUEST_TONE[request.state]} variant="status">
                {p[request.state]}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      <PullRequestForm
        canWrite={canWrite}
        defaultTarget={defaultTarget}
        isPending={isPending}
        noun={noun}
        remoteBranch={remote.branch}
        targets={targets}
        onCreate={onCreate}
      />
    </Panel>
  );
}

function PullRequestForm({
  canWrite,
  defaultTarget,
  isPending,
  noun,
  onCreate,
  remoteBranch,
  targets
}: Readonly<{
  canWrite: boolean;
  defaultTarget: string;
  isPending: boolean;
  noun: string;
  remoteBranch: string;
  targets: readonly GitBranch[];
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const p = useMessages().gitWorkflow.pullRequests;
  if (!canWrite) return <p className="m-0 text-sm text-muted-foreground">{formatMessage(p.readOnly, { noun })}</p>;
  if (targets.length === 0) return <p className="m-0 text-sm text-muted-foreground">{p.noTargets}</p>;
  return (
    <form aria-busy={isPending} className="grid gap-4" key={`${remoteBranch}:${defaultTarget}`} onSubmit={onCreate}>
      <SelectField
        defaultValue={defaultTarget}
        disabled={isPending}
        label={p.targetBranch}
        name="targetBranch"
        options={targets.map((branch) => ({ label: branch.name, value: branch.name }))}
        required
      />
      <TextField autoComplete="off" disabled={isPending} label={p.title} maxLength={256} name="title" required />
      <TextareaField disabled={isPending} label={p.body} maxLength={60_000} name="body" />
      <Button className="justify-self-start" disabled={isPending} type="submit">
        {formatMessage(p.submit, { noun })}
      </Button>
    </form>
  );
}
