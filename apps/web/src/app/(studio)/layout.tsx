import { getMfaStatus } from "@/services/mfa/api.ts";
import { getCurrentUser } from "@/services/session/api.ts";

import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export default async function StudioLayout({ children }: Readonly<{ children: ReactNode }>) {
  try {
    const client = await createServerApiClient();
    await getCurrentUser(client);
    const mfa = await getMfaStatus(client);
    if (mfa.data.restricted) redirect("/mfa");
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) {
      const requestPath = (await headers()).get("x-nuriteo-request-path") ?? "/workspaces";
      redirect(signInHref(requestPath));
    }
    const t = await getMessages();
    return (
      <EntryUnavailable
        title={t.studio.unavailableTitle}
        description={t.studio.sessionUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/workspaces"
      />
    );
  }

  return <div className="min-h-screen bg-page">{children}</div>;
}
