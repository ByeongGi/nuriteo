"use client";

import type { GitConnection, GitProvider, Project } from "@nuriteo/api-client";
import type { FormEvent } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  CollapsibleContent,
  CollapsibleIndicator,
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger
} from "@/components/ui/collapsible.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectGitWorkflow } from "@/projects/_components/project-git-workflow.tsx";
import { useProjectGitPanel } from "@/projects/_hooks/use-project-git-panel.ts";

/** Walks through one step at a time: connect an account, import a repository, then keep it in sync. */
export function ProjectGitPanel({ project }: Readonly<{ project: Project }>) {
  const g = useMessages().projectPanels.git;
  const git = useProjectGitPanel(project);
  const { connections, feedback, isPending, loading, providers, remote } = git;

  if (loading)
    return (
      <Panel>
        <p aria-live="polite" className="m-0 text-sm text-muted-foreground">
          {g.loading}
        </p>
      </Panel>
    );

  const hasConnection = connections.length > 0;
  const feedbackTone = feedback?.error === true ? "error" : "success";
  const feedbackNotice = feedback === undefined ? null : <Feedback tone={feedbackTone}>{feedback.text}</Feedback>;
  if (!git.isLoaded) return feedbackNotice;

  return (
    <>
      {feedbackNotice}
      {providers.length === 0 && !hasConnection ? (
        <Panel>
          <EmptyState title={g.noProvidersTitle}>{g.noProvidersBody}</EmptyState>
        </Panel>
      ) : null}
      {remote !== undefined && (
        <>
          <Panel
            actions={
              <Button disabled={isPending} onClick={() => void git.pull()}>
                {g.pull}
              </Button>
            }
            description={formatMessage(g.remoteDescription, {
              branch: remote.branch,
              provider: git.activeProvider?.displayName ?? g.registeredProvider
            })}
            title={g.remoteTitle}
          >
            <p className="m-0 break-all text-sm text-foreground">{remote.repositoryUrl}</p>
            <p className="m-0 text-xs text-muted-foreground">
              {formatMessage(g.lastSyncedCommit, { sha: remote.remoteHeadSha.slice(0, 12) })}
            </p>
          </Panel>
          <Panel description={formatMessage(g.pushDescription, { branch: remote.branch })} title={g.pushTitle}>
            {git.activeProvider?.allowsWrite === false ? (
              <p className="m-0 text-sm text-muted-foreground">{g.readOnlyProvider}</p>
            ) : (
              <form aria-busy={isPending} className="grid gap-4" key={remote.branch} onSubmit={git.push}>
                <TextField
                  autoComplete="off"
                  disabled={isPending}
                  label={g.commitMessage}
                  maxLength={10_240}
                  name="commitMessage"
                  required
                />
                <TextField
                  autoCapitalize="none"
                  autoComplete="off"
                  defaultValue={remote.branch}
                  description={g.pushBranchDescription}
                  disabled={isPending}
                  label={g.pushBranchLabel}
                  maxLength={255}
                  name="branch"
                  required
                  spellCheck={false}
                />
                <Button className="justify-self-start" disabled={isPending} type="submit">
                  {g.commitAndPush}
                </Button>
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
        <Panel description={g.importDescription} title={g.importTitle}>
          <form aria-busy={isPending} className="grid gap-4" onSubmit={git.importRepository}>
            <TextField
              disabled={isPending}
              inputMode="url"
              label={g.repositoryUrl}
              name="repositoryUrl"
              placeholder="https://git.example.com/team/project.git"
              required
              type="url"
            />
            <TextField
              autoCapitalize="none"
              autoComplete="off"
              defaultValue="main"
              disabled={isPending}
              label={g.branch}
              maxLength={255}
              name="branch"
              required
              spellCheck={false}
            />
            <Button className="justify-self-start" disabled={isPending} type="submit">
              {g.importTitle}
            </Button>
          </form>
        </Panel>
      ) : null}
      {hasConnection ? (
        <Panel description={g.connectionsDescription} title={g.connectionsTitle}>
          {connections.map((connection) => (
            <ConnectionSettings
              connection={connection}
              isPending={isPending}
              isUsedByRemote={remote?.providerId === connection.providerId}
              key={connection.id}
              name={
                providers.find((provider) => provider.id === connection.providerId)?.displayName ??
                g.unavailableProvider
              }
              onDisconnect={() => git.setPendingDisconnect(connection)}
              onRotate={(event) => void git.rotate(event, connection)}
            />
          ))}
        </Panel>
      ) : null}
      {git.availableProviders.length > 0 ? (
        <ConnectProvider
          hasConnection={hasConnection}
          isPending={isPending}
          providers={git.availableProviders}
          onSubmit={git.connect}
        />
      ) : null}
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={g.disconnect}
        description={g.disconnectDescription}
        open={git.pendingDisconnect !== undefined}
        title={g.disconnectTitle}
        onCancel={() => git.setPendingDisconnect(undefined)}
        onConfirm={() => void git.disconnect()}
      />
    </>
  );
}

function ConnectProvider({
  hasConnection,
  isPending,
  onSubmit,
  providers
}: Readonly<{
  hasConnection: boolean;
  isPending: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  providers: readonly GitProvider[];
}>) {
  const g = useMessages().projectPanels.git;
  return (
    <Panel
      description={hasConnection ? undefined : g.connectDescription}
      title={hasConnection ? g.connectAnotherTitle : g.connectTitle}
    >
      <form aria-busy={isPending} className="grid gap-4" onSubmit={onSubmit}>
        <SelectField
          disabled={isPending}
          label={g.provider}
          name="providerId"
          options={providers.map((provider) => ({
            value: provider.id,
            label: `${provider.displayName} · ${provider.host}`
          }))}
          placeholder={g.providerPlaceholder}
          required
        />
        <TextField
          autoComplete="off"
          description={g.tokenHelp}
          disabled={isPending}
          label={g.token}
          maxLength={61_440}
          name="token"
          required
          type="password"
        />
        <Button className="justify-self-start" disabled={isPending} type="submit">
          {g.connect}
        </Button>
      </form>
    </Panel>
  );
}

function ConnectionSettings({
  connection,
  isPending,
  isUsedByRemote,
  name,
  onDisconnect,
  onRotate
}: Readonly<{
  connection: GitConnection;
  isPending: boolean;
  isUsedByRemote: boolean;
  name: string;
  onDisconnect: () => void;
  onRotate: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const g = useMessages().projectPanels.git;
  return (
    <CollapsibleRoot className="rounded-none border-0">
      <CollapsibleTrigger className="px-0">
        <span className="flex flex-wrap items-center gap-2">
          {name}
          {isUsedByRemote ? (
            <Badge size="sm" tone="success" variant="status">
              {g.usedByProject}
            </Badge>
          ) : null}
        </span>
        <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
          {g.manageToken}
          <CollapsibleIndicator />
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <CollapsibleContent className="grid gap-4 border-0 px-0.5">
          <form className="grid gap-3" onSubmit={onRotate}>
            <TextField
              autoComplete="off"
              description={g.tokenHelp}
              disabled={isPending}
              id={`git-token-${connection.id}`}
              label={formatMessage(g.newToken, { name })}
              maxLength={61_440}
              name="token"
              required
              type="password"
            />
            <Button className="justify-self-start" disabled={isPending} type="submit">
              {g.rotateToken}
            </Button>
          </form>
          {isUsedByRemote ? (
            <p className="m-0 text-sm">{g.cannotDisconnect}</p>
          ) : (
            <Button className="justify-self-start" disabled={isPending} variant="ghost" onClick={onDisconnect}>
              {g.disconnect}
            </Button>
          )}
        </CollapsibleContent>
      </CollapsiblePanel>
    </CollapsibleRoot>
  );
}
