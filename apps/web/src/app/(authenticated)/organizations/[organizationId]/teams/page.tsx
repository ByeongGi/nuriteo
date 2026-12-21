import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.legacy.teamsTitle };
}

interface LegacyTeamsPageProps {
  readonly params: Promise<{ organizationId: string }>;
  readonly searchParams: Promise<{ team?: string | string[] }>;
}

export default async function LegacyTeamsPage({ params, searchParams }: LegacyTeamsPageProps) {
  const { organizationId } = await params;
  const t = await getMessages();
  try {
    const collection = await getCurrentWorkspaces(await createServerApiClient());
    const workspace = collection.data.workspaces.find(
      (item) => item.ownerType === "organization" && item.ownerId === organizationId
    );
    if (workspace === undefined) redirect("/workspaces");

    const requestedTeam = (await searchParams).team;
    const base = `/workspaces/${encodeURIComponent(workspace.storageScopeId)}/teams`;
    redirect(typeof requestedTeam === "string" ? `${base}/${encodeURIComponent(requestedTeam)}` : base);
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={t.accountPages.legacy.teamsUnavailableTitle}
        description={t.accountPages.legacy.teamsUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/workspaces"
      />
    );
  }
}
