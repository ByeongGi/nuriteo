import { formatMessage } from "#src/i18n/format.ts";
import { getMessages } from "#src/i18n/server.ts";
import { getOrganization } from "@/services/organizations/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";
import type { Workspace } from "@nuriteo/api-client";

import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { TechnicalDetails } from "@/app/(workspace)/_components/technical-details.tsx";
import { canOfferOwnerActions } from "@/app/(workspace)/_utils/can-offer-owner-actions.ts";
import { WorkspaceNameForm } from "@/app/(workspace)/workspaces/[workspaceId]/settings/_components/workspace-name-form.tsx";
import { Badge } from "#src/components/ui/badge.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.workspaceSettings.title };
}

type ServerClient = Awaited<ReturnType<typeof createServerApiClient>>;

export default async function WorkspaceSettingsPage({ params }: { readonly params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  const client = await createServerApiClient();
  const workspaces = (await getCurrentWorkspaces(client)).data.workspaces;
  const workspace = workspaces.find((item) => item.storageScopeId === workspaceId);
  if (workspace === undefined) redirect("/workspaces");
  const w = (await getMessages()).workspacePages;

  return (
    <Page>
      <PageHeader title={w.workspaceSettings.title} />
      <PageForm>
        {workspace.ownerType === "organization" ? (
          <OrganizationSettings client={client} workspace={workspace} />
        ) : (
          <PersonalSettings workspace={workspace} />
        )}
        <TechnicalDetails items={[{ label: w.workspaceSettings.workspaceId, value: workspace.storageScopeId }]} />
      </PageForm>
    </Page>
  );
}

async function PersonalSettings({ workspace }: Readonly<{ workspace: Workspace }>) {
  const s = (await getMessages()).workspacePages.workspaceSettings;
  return (
    <Panel description={s.personalDescription} title={formatMessage(s.personalTitle, { name: workspace.displayLabel })}>
      <p className="m-0 text-sm text-foreground">{s.personalHint}</p>
      <Link className={buttonVariants({ className: "justify-self-start" })} href="/workspaces/new/organization">
        {s.createShared}
      </Link>
    </Panel>
  );
}

async function OrganizationSettings({ client, workspace }: Readonly<{ client: ServerClient; workspace: Workspace }>) {
  const [organization, canRename] = await Promise.all([
    getOrganization(client, workspace.ownerId),
    canOfferOwnerActions(client, workspace.ownerId)
  ]);
  const base = `/workspaces/${encodeURIComponent(workspace.storageScopeId)}`;
  const s = (await getMessages()).workspacePages.workspaceSettings;
  return (
    <>
      {canRename ? (
        <WorkspaceNameForm etag={organization.etag} organization={organization.data} />
      ) : (
        <Panel
          description={formatMessage(s.slugDescription, { slug: organization.data.slug })}
          title={organization.data.displayName}
        >
          <p className="m-0 text-sm text-foreground">{s.ownerCanRename}</p>
        </Panel>
      )}
      {organization.data.status === "archived" ? (
        <Badge className="justify-self-start" tone="warning" variant="status">
          {s.archived}
        </Badge>
      ) : null}
      <Panel
        actions={
          <Link className={buttonVariants()} href={`${base}/members`}>
            {s.viewMembers}
          </Link>
        }
        description={s.accessDescription}
        title={s.accessTitle}
      >
        <p className="m-0 text-sm text-foreground">{s.accessNote}</p>
      </Panel>
    </>
  );
}
