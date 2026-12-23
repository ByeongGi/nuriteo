"use client";

import { useCallback, useEffect, useState } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { gitSchemas } from "@/projects/_schema/project-git.ts";
import { changeFailureMessage } from "@/projects/_utils/project-changes.ts";
import { GitWorkflowError, gitFailureMessage, gitWorkflowFailureMessage } from "@/projects/_utils/project-git.ts";
import {
  createGitBranch,
  createGitPullRequest,
  getProjectChangeFile,
  listGitBranches,
  listGitPullRequests,
  listProjectChanges,
  revertProjectChanges,
  switchGitBranch
} from "@/services/git/api.ts";

import type { FormEvent } from "react";
import type { GitBranch, GitPullRequest, GitRemote, ProjectChanges, ProjectFileDiff } from "@nuriteo/api-client";

interface WorkflowInput {
  readonly projectId: string;
  readonly remote: GitRemote;
  readonly remoteEtag: string | undefined;
  readonly run: (action: () => Promise<string>) => Promise<void>;
  readonly onRemoteChange: (remote: GitRemote, etag: string) => void;
}

/**
 * Changes, branches and pull requests of a linked repository. Every action
 * works on the server-saved files; unsaved Studio drafts are not included.
 */
export function useProjectGitWorkflow({ onRemoteChange, projectId, remote, remoteEtag, run }: WorkflowInput) {
  const t = useMessages();
  const r = useMessages().gitWorkflow.results;
  const { gitCreateBranchSchema, gitPullRequestSchema } = gitSchemas(t);
  const [changes, setChanges] = useState<ProjectChanges>();
  const [changesError, setChangesError] = useState<string>();
  const [branches, setBranches] = useState<readonly GitBranch[]>();
  const [branchesError, setBranchesError] = useState<string>();
  const [pullRequests, setPullRequests] = useState<readonly GitPullRequest[]>([]);
  const [pendingSwitch, setPendingSwitch] = useState<string>();
  const [pendingRevert, setPendingRevert] = useState<string>();

  const loadChanges = useCallback(
    async (signal?: AbortSignal) => {
      setChangesError(undefined);
      try {
        const result = await listProjectChanges(
          createBrowserApiClient(),
          projectId,
          signal === undefined ? {} : { signal }
        );
        setChanges(result.data);
      } catch (error) {
        if (signal?.aborted !== true) setChangesError(changeFailureMessage(error, t));
      }
    },
    [projectId, t]
  );

  const loadBranches = useCallback(
    async (signal?: AbortSignal) => {
      setBranchesError(undefined);
      try {
        const result = await listGitBranches(
          createBrowserApiClient(),
          projectId,
          signal === undefined ? {} : { signal }
        );
        setBranches(result.data.branches);
      } catch (error) {
        if (signal?.aborted !== true) setBranchesError(gitFailureMessage(error, t));
      }
    },
    [projectId, t]
  );

  const loadPullRequests = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const result = await listGitPullRequests(
          createBrowserApiClient(),
          projectId,
          signal === undefined ? {} : { signal }
        );
        setPullRequests(result.data);
      } catch {
        // The list is supplementary; the create form still works without it.
      }
    },
    [projectId]
  );

  // Reload whenever the linked branch or commit moves (pull, push, switch).
  useEffect(() => {
    const controller = new AbortController();
    void loadChanges(controller.signal);
    void loadBranches(controller.signal);
    void loadPullRequests(controller.signal);
    return () => controller.abort();
  }, [loadBranches, loadChanges, loadPullRequests, remote.branch, remote.remoteHeadSha]);

  async function loadFile(path: string): Promise<ProjectFileDiff> {
    return (await getProjectChangeFile(createBrowserApiClient(), { projectId, path })).data;
  }

  const uncommittedCount = changes?.base.kind === "git" ? changes.files.length : 0;

  function requestSwitch(branch: string) {
    if (uncommittedCount > 0) {
      setPendingSwitch(branch);
      return;
    }
    void switchBranch(branch, false);
  }

  async function switchBranch(branch: string, discardChanges: boolean) {
    setPendingSwitch(undefined);
    if (remoteEtag === undefined) return;
    await run(async () => {
      try {
        const result = await switchGitBranch(
          createBrowserApiClient(),
          {
            projectId,
            etag: remoteEtag,
            branch,
            discardChanges
          },
          { csrfToken: readCsrfCredential() }
        );
        onRemoteChange(result.data.remote, result.etag);
        return discardChanges ? formatMessage(r.switchedDiscarded, { branch }) : formatMessage(r.switched, { branch });
      } catch (error) {
        throw new GitWorkflowError(gitWorkflowFailureMessage(error, "switch", t));
      }
    });
  }

  async function createBranch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (remoteEtag === undefined) return;
    const form = event.currentTarget;
    const input = new FormData(form);
    const parsed = gitCreateBranchSchema.safeParse({
      name: String(input.get("name") ?? ""),
      checkout: input.get("checkout") === "on"
    });
    if (!parsed.success) {
      await run(async () => {
        throw new GitWorkflowError(parsed.error.issues[0]?.message ?? r.checkInput);
      });
      return;
    }
    await run(async () => {
      try {
        const result = await createGitBranch(
          createBrowserApiClient(),
          {
            projectId,
            etag: remoteEtag,
            name: parsed.data.name,
            checkout: parsed.data.checkout
          },
          { csrfToken: readCsrfCredential() }
        );
        onRemoteChange(result.data, result.etag);
        form.reset();
        void loadBranches();
        return parsed.data.checkout
          ? formatMessage(r.branchCreatedLinked, { branch: parsed.data.name })
          : formatMessage(r.branchCreated, { branch: parsed.data.name });
      } catch (error) {
        throw new GitWorkflowError(gitWorkflowFailureMessage(error, "branch", t));
      }
    });
  }

  async function revertFile(path: string) {
    setPendingRevert(undefined);
    if (remoteEtag === undefined) return;
    await run(async () => {
      try {
        await revertProjectChanges(
          createBrowserApiClient(),
          { projectId, etag: remoteEtag, paths: [path] },
          { csrfToken: readCsrfCredential() }
        );
        await loadChanges();
        return formatMessage(r.reverted, { path });
      } catch (error) {
        throw new GitWorkflowError(gitWorkflowFailureMessage(error, "revert", t));
      }
    });
  }

  async function createPullRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = new FormData(form);
    const parsed = gitPullRequestSchema.safeParse({
      title: String(input.get("title") ?? ""),
      body: String(input.get("body") ?? ""),
      targetBranch: String(input.get("targetBranch") ?? "")
    });
    if (!parsed.success) {
      await run(async () => {
        throw new GitWorkflowError(parsed.error.issues[0]?.message ?? r.checkInput);
      });
      return;
    }
    await run(async () => {
      try {
        const result = await createGitPullRequest(
          createBrowserApiClient(),
          { projectId, ...parsed.data },
          { csrfToken: readCsrfCredential() }
        );
        setPullRequests((items) => [result.data, ...items.filter((item) => item.id !== result.data.id)]);
        form.reset();
        return formatMessage(r.pullRequestOpened, { number: result.data.number });
      } catch (error) {
        throw new GitWorkflowError(gitWorkflowFailureMessage(error, "pull-request", t));
      }
    });
  }

  return {
    branches,
    branchesError,
    changes,
    changesError,
    createBranch,
    createPullRequest,
    loadBranches,
    loadChanges,
    loadFile,
    pendingRevert,
    pendingSwitch,
    pullRequests,
    requestSwitch,
    revertFile,
    setPendingRevert,
    setPendingSwitch,
    switchBranch,
    uncommittedCount
  };
}
