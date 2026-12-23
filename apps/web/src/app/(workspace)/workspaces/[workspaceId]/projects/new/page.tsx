import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { ProjectCreateForm } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_components/project-create-form.tsx";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { getMessages } from "#src/i18n/server.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).projectCreate.metadataTitle };
}

export default async function NewProjectPage({
  params,
  searchParams
}: Readonly<{
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{ source?: string | string[] }>;
}>) {
  const [{ workspaceId }, query] = await Promise.all([params, searchParams]);
  // Kernel-only templates (Vue, Svelte, vanilla TypeScript, Express) are offered only when the Studio
  // runs on the virtual kernel; the shipped runtime cannot start them.
  // ?source=zip opens the form on the zip import, as the first-project guide links it.
  const initialSource = query.source === "zip" ? "zip" : "template";
  const t = await getMessages();
  try {
    const workspaces = (await getCurrentWorkspaces(await createServerApiClient())).data.workspaces;
    const workspace = workspaces.find((item) => item.storageScopeId === workspaceId);
    if (workspace === undefined) redirect("/workspaces");

    return (
      <Page>
        <PageHeader
          back={{ href: `/workspaces/${encodeURIComponent(workspaceId)}`, label: t.projectCreate.back }}
          description={formatMessage(t.projectCreate.description, { workspace: workspace.displayLabel })}
          title={t.projectCreate.title}
        />
        <PageForm>
          <ProjectCreateForm
            initialSource={initialSource}
            virtualKernel={process.env.NURITEO_VIRTUAL_KERNEL === "1"}
            workspace={workspace}
          />
        </PageForm>
      </Page>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={t.projectCreate.unavailableTitle}
        description={t.projectCreate.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/projects/new`}
      />
    );
  }
}
