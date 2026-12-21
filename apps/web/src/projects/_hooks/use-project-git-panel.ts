"use client";

import { useEffect, useState } from "react";

import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { gitCommitToBranchSchema, gitConnectSchema, gitImportSchema, gitRotateTokenSchema } from "@/projects/_schema/project-git.ts";
import { connectionEtag, gitFailureMessage, takeSecret } from "@/projects/_utils/project-git.ts";
import {
  commitAndPushGitRemote,
  connectGitProvider,
  disconnectGitProvider,
  getGitRemote,
  importGitRepository,
  listGitConnections,
  listGitProviders,
  pullGitRemote,
  rotateGitCredential
} from "@/services/git/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { FormEvent } from "react";
import type { GitConnection, GitProvider, GitRemote, Project } from "@nuriteo/api-client";

export function useProjectGitPanel(project: Project) {
  const mutation = useExclusiveMutation();
  const [providers, setProviders] = useState<readonly GitProvider[]>([]);
  const [connections, setConnections] = useState<readonly GitConnection[]>([]);
  const [remote, setRemote] = useState<GitRemote>();
  const [remoteEtag, setRemoteEtag] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [isLoaded, setIsLoaded] = useState(false);
  const [pendingDisconnect, setPendingDisconnect] = useState<GitConnection>();
  const [feedback, setFeedback] = useState<{ readonly error: boolean; readonly text: string }>();

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setFeedback(undefined);
      try {
        const client = createBrowserApiClient();
        const [providerResult, connectionResult, remoteResult] = await Promise.all([
          listGitProviders(client, { signal: controller.signal }),
          listGitConnections(client, { signal: controller.signal }),
          getGitRemote(client, project.id, { signal: controller.signal }).catch((error: unknown) => {
            if (error instanceof ApiError && error.status === 404) return undefined;
            throw error;
          })
        ]);
        setProviders(providerResult.data);
        setConnections(connectionResult.data);
        setRemote(remoteResult?.data);
        setRemoteEtag(remoteResult?.etag);
        setIsLoaded(true);
      } catch (error) {
        if (!controller.signal.aborted) {
          setFeedback({ error: true, text: gitFailureMessage(error) });
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [project.id]);

  async function run(action: () => Promise<string>) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        setFeedback({ error: false, text: await action() });
      } catch (error) {
        setFeedback({ error: true, text: gitFailureMessage(error) });
      }
    });
  }

  function rejectForm(message: string | undefined) {
    setFeedback({ error: true, text: message ?? "입력값을 확인하세요." });
  }

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const token = takeSecret(form, "token");
    const input = new FormData(form);
    const parsed = gitConnectSchema.safeParse({
      providerId: String(input.get("providerId") ?? ""),
      token
    });
    if (!parsed.success) {
      rejectForm(parsed.error.issues[0]?.message);
      return;
    }
    await run(async () => {
      const result = await connectGitProvider(
        createBrowserApiClient(),
        parsed.data.providerId,
        parsed.data.token,
        { csrfToken: readCsrfCredential() }
      );
      setConnections((items) => [...items, result.data]);
      form.reset();
      return "Git 계정을 연결했습니다. 토큰은 다시 표시되지 않습니다.";
    });
  }

  async function rotate(event: FormEvent<HTMLFormElement>, connection: GitConnection) {
    event.preventDefault();
    const form = event.currentTarget;
    const token = takeSecret(form, "token");
    const parsed = gitRotateTokenSchema.safeParse({ token });
    if (!parsed.success) {
      rejectForm(parsed.error.issues[0]?.message);
      return;
    }
    await run(async () => {
      const result = await rotateGitCredential(
        createBrowserApiClient(),
        { id: connection.id, etag: connectionEtag(connection) },
        parsed.data.token,
        { csrfToken: readCsrfCredential() }
      );
      setConnections((items) => items.map((item) => item.id === connection.id ? result.data : item));
      form.reset();
      return "토큰을 교체했습니다.";
    });
  }

  async function disconnect() {
    const connection = pendingDisconnect;
    if (connection === undefined) return;
    setPendingDisconnect(undefined);
    await run(async () => {
      await disconnectGitProvider(
        createBrowserApiClient(),
        { id: connection.id, etag: connectionEtag(connection) },
        { csrfToken: readCsrfCredential() }
      );
      setConnections((items) => items.filter((item) => item.id !== connection.id));
      return "Git 계정 연결을 해제했습니다.";
    });
  }

  async function importRepository(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    const parsed = gitImportSchema.safeParse({
      repositoryUrl: String(input.get("repositoryUrl") ?? ""),
      branch: String(input.get("branch") ?? "")
    });
    if (!parsed.success) {
      rejectForm(parsed.error.issues[0]?.message);
      return;
    }
    await run(async () => {
      const result = await importGitRepository(createBrowserApiClient(), {
        projectId: project.id,
        repositoryUrl: parsed.data.repositoryUrl,
        branch: parsed.data.branch
      }, { csrfToken: readCsrfCredential() });
      setRemote(result.data.remote);
      setRemoteEtag(result.etag);
      return "저장소를 가져왔습니다. Studio에서 파일을 확인하세요.";
    });
  }

  async function pull() {
    if (remoteEtag === undefined) return;
    await run(async () => {
      const result = await pullGitRemote(
        createBrowserApiClient(),
        project.id,
        remoteEtag,
        { csrfToken: readCsrfCredential() }
      );
      setRemote(result.data.remote);
      setRemoteEtag(result.etag);
      return result.data.changedObjects === 0 ? "이미 최신 상태입니다." : "저장소의 변경사항을 프로젝트에 가져왔습니다.";
    });
  }

  async function push(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (remoteEtag === undefined) return;
    const form = event.currentTarget;
    const input = new FormData(form);
    const parsed = gitCommitToBranchSchema.safeParse({
      commitMessage: String(input.get("commitMessage") ?? ""),
      branch: String(input.get("branch") ?? remote?.branch ?? "")
    });
    if (!parsed.success) {
      rejectForm(parsed.error.issues[0]?.message);
      return;
    }
    const targetBranch = parsed.data.branch === remote?.branch ? undefined : parsed.data.branch;
    await run(async () => {
      const result = await commitAndPushGitRemote(createBrowserApiClient(), {
        projectId: project.id,
        etag: remoteEtag,
        commitMessage: parsed.data.commitMessage,
        branch: targetBranch
      }, { csrfToken: readCsrfCredential() });
      setRemote(result.data.remote);
      setRemoteEtag(result.etag);
      form.reset();
      const sha = result.data.headSha.slice(0, 12);
      return targetBranch === undefined
        ? `${sha} 커밋을 원격 저장소에 반영했습니다.`
        : `${sha} 커밋을 ${targetBranch} 브랜치에 반영하고 이 프로젝트를 그 브랜치에 연결했습니다.`;
    });
  }

  const connectedProviderIds = new Set(connections.map((connection) => connection.providerId));
  const availableProviders = providers.filter((provider) => !connectedProviderIds.has(provider.id));
  const activeProvider = remote === undefined
    ? undefined
    : providers.find((provider) => provider.id === remote.providerId);

  function updateRemote(next: GitRemote, etag: string) {
    setRemote(next);
    setRemoteEtag(etag);
  }

  return {
    activeProvider,
    availableProviders,
    connect,
    connections,
    disconnect,
    feedback,
    importRepository,
    isLoaded,
    isPending: mutation.isPending,
    loading,
    pendingDisconnect,
    providers,
    pull,
    push,
    remote,
    remoteEtag,
    rotate,
    run,
    setPendingDisconnect,
    updateRemote
  };
}
