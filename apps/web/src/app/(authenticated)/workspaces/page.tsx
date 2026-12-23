import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import {
  EmptyWorkspaceScreen,
  WorkspaceScreen
} from "@/app/(authenticated)/workspaces/_components/workspace-catalog.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspaces.metadataTitle };
}

interface WorkspacesPageProps {
  readonly searchParams: Promise<{
    invitation?: string | string[] | undefined;
    joined?: string | string[] | undefined;
  }>;
}

export default async function WorkspacesPage({ searchParams }: WorkspacesPageProps) {
  const { invitation, joined } = await searchParams;
  const t = await getMessages();
  const invitationStatus = invitationResult(invitation, joined, t);
  try {
    const client = await createServerApiClient();
    const result = await getCurrentWorkspaces(client);
    const workspaces = result.data.workspaces;
    if (workspaces.length === 0) {
      return <EmptyWorkspaceScreen />;
    }

    return <WorkspaceScreen invitationStatus={invitationStatus} workspaces={workspaces} />;
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) {
      redirect("/sign-in");
    }

    return (
      <EntryUnavailable
        description={t.workspaces.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/workspaces"
        title={t.errors.workspaceUnavailableTitle}
      />
    );
  }
}

function invitationResult(
  invitation: string | string[] | undefined,
  joined: string | string[] | undefined,
  t: Messages
): string | undefined {
  if (joined === "1") return t.workspaces.invitationAccepted;
  if (invitation === "declined") return t.workspaces.invitationDeclined;
  return undefined;
}
