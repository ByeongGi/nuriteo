"use client";

import { useState } from "react";

import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { shareExpiryInstant, shareLinkUrl, type ShareExpiryChoice } from "@/projects/_utils/project-share-links.ts";
import { ApiError } from "@/services/http/api.ts";
import { createProjectShareLink, listProjectShareLinks, revokeProjectShareLink } from "@/services/project-sharing/api.ts";

import type { ProjectOwner, ProjectShareLink, ProjectShareScope } from "@nuriteo/api-client";

interface Feedback {
  readonly error: boolean;
  readonly text: string;
}

export function useProjectShareLinks(owner: ProjectOwner, projectId: string, initialLinks: readonly ProjectShareLink[]) {
  const [links, setLinks] = useState(initialLinks);
  const [scope, setScope] = useState<ProjectShareScope>("anyone");
  const [expiry, setExpiry] = useState<ShareExpiryChoice>("7");
  const [createdUrl, setCreatedUrl] = useState<string>();
  const [revoking, setRevoking] = useState<ProjectShareLink>();
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>();

  async function refresh(client = createBrowserApiClient()) {
    setLinks((await listProjectShareLinks(client, { owner, projectId })).data.items);
  }

  async function create() {
    if (pending) return;
    setPending(true);
    setFeedback(undefined);
    setCreatedUrl(undefined);
    try {
      const client = createBrowserApiClient();
      const result = await createProjectShareLink(client, {
        owner,
        projectId,
        scope,
        expiresAt: shareExpiryInstant(expiry, Date.now())
      }, { csrfToken: readCsrfCredential() });
      setCreatedUrl(shareLinkUrl(globalThis.location.origin, result.data.token));
      setLinks((current) => [result.data.link, ...current]);
    } catch (cause) {
      setFeedback({ error: true, text: shareLinkError(cause, "create") });
    } finally {
      setPending(false);
    }
  }

  async function confirmRevoke() {
    const link = revoking;
    if (link === undefined || pending) return;
    setPending(true);
    setFeedback(undefined);
    try {
      const client = createBrowserApiClient();
      await revokeProjectShareLink(client, { owner, projectId, linkId: link.id }, { csrfToken: readCsrfCredential() });
      setRevoking(undefined);
      setFeedback({ error: false, text: "공유 링크를 폐기했습니다. 이 링크로는 더 이상 열 수 없습니다." });
      await refresh(client).catch(() => undefined);
    } catch (cause) {
      setRevoking(undefined);
      setFeedback({ error: true, text: shareLinkError(cause, "revoke") });
    } finally {
      setPending(false);
    }
  }

  return {
    confirmRevoke,
    create,
    createdUrl,
    expiry,
    feedback,
    links,
    pending,
    revoking,
    scope,
    setExpiry,
    setRevoking,
    setScope
  };
}

function shareLinkError(error: unknown, action: "create" | "revoke"): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "세션이 종료되었습니다. 다시 로그인한 뒤 시도하세요.";
    if (error.status === 403) return "공유 링크는 프로젝트 관리 권한이 있는 사람만 관리할 수 있습니다.";
    if (error.status === 404) return "프로젝트를 찾을 수 없습니다. 페이지를 새로고침하세요.";
    if (error.status === 409 && action === "create") return "사용 중인 공유 링크가 너무 많습니다. 쓰지 않는 링크를 폐기한 뒤 다시 만드세요.";
    if (error.status === 422) return "공유 범위와 만료 기간을 확인하고 다시 시도하세요.";
  }
  return action === "create"
    ? "공유 링크를 만들지 못했습니다. 잠시 후 다시 시도하세요."
    : "공유 링크를 폐기하지 못했습니다. 잠시 후 다시 시도하세요.";
}
