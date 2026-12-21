"use client";

import { useState } from "react";

import { formatMessage } from "@/i18n/format.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { unlinkOidcIdentity } from "@/services/oidc/api.ts";

import type { OidcIdentity } from "@nuriteo/api-client";

export function useIdentityConnections(initialIdentities: readonly OidcIdentity[]) {
  const m = useMessages().accountPages.identities;
  const mutation = useExclusiveMutation();
  const [identities, setIdentities] = useState(initialIdentities);
  const [message, setMessage] = useState<{ readonly error: boolean; readonly text: string }>();
  const [pendingIdentity, setPendingIdentity] = useState<OidcIdentity>();

  async function unlink(identity: OidcIdentity) {
    await mutation.run(async () => {
      setMessage(undefined);
      try {
        await unlinkOidcIdentity(createBrowserApiClient(), identity.providerId, { csrfToken: readCsrfCredential() });
        setIdentities((items) => items.filter((item) => item.providerId !== identity.providerId));
        setPendingIdentity(undefined);
        setMessage({ error: false, text: formatMessage(m.unlinked, { provider: identity.providerDisplayName }) });
      } catch (error) {
        setPendingIdentity(undefined);
        setMessage({
          error: true,
          text: error instanceof ApiError && error.status === 409
            ? m.lastMethod
            : m.unlinkFailed
        });
      }
    });
  }

  function confirmUnlink() {
    if (pendingIdentity) void unlink(pendingIdentity);
  }

  return {
    cancelUnlink: () => setPendingIdentity(undefined),
    confirmUnlink,
    identities,
    isPending: mutation.isPending,
    message,
    pendingIdentity,
    requestUnlink: setPendingIdentity
  };
}
