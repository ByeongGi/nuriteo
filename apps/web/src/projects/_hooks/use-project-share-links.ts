"use client";

import { useState } from "react";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/ko.ts";

import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { shareExpiryInstant, shareLinkUrl, type ShareExpiryChoice } from "@/projects/_utils/project-share-links.ts";
import { ApiError } from "@/services/http/api.ts";
import {
  createProjectShareLink,
  listProjectShareLinks,
  revokeProjectShareLink
} from "@/services/project-sharing/api.ts";

import type { ProjectOwner, ProjectShareLink, ProjectShareScope } from "@nuriteo/api-client";

interface Feedback {
  readonly error: boolean;
  readonly text: string;
}

export function useProjectShareLinks(
  owner: ProjectOwner,
  projectId: string,
  initialLinks: readonly ProjectShareLink[]
) {
  const t = useMessages();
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
      const result = await createProjectShareLink(
        client,
        {
          owner,
          projectId,
          scope,
          expiresAt: shareExpiryInstant(expiry, Date.now())
        },
        { csrfToken: readCsrfCredential() }
      );
      setCreatedUrl(shareLinkUrl(globalThis.location.origin, result.data.token));
      setLinks((current) => [result.data.link, ...current]);
    } catch (cause) {
      setFeedback({ error: true, text: shareLinkError(cause, "create", t) });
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
      setFeedback({ error: false, text: t.projectPanels.shareLinks.revoked });
      await refresh(client).catch(() => undefined);
    } catch (cause) {
      setRevoking(undefined);
      setFeedback({ error: true, text: shareLinkError(cause, "revoke", t) });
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

function shareLinkError(error: unknown, action: "create" | "revoke", t: Messages): string {
  const s = t.projectPanels.shareLinks;
  if (error instanceof ApiError) {
    if (error.status === 401) return s.errorSession;
    if (error.status === 403) return s.errorForbidden;
    if (error.status === 404) return s.errorNotFound;
    if (error.status === 409 && action === "create") return s.errorTooMany;
    if (error.status === 422) return s.errorInvalid;
  }
  return action === "create" ? s.errorCreate : s.errorRevoke;
}
