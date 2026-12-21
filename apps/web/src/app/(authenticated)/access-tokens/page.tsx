import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
import { redirect } from "next/navigation";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.legacy.accessTokensTitle };
}

export default async function LegacyAccessTokensPage({
  searchParams
}: Readonly<{
  searchParams: Promise<{
    projectId?: string | string[];
    workspace?: string | string[];
  }>;
}>) {
  const query = await searchParams;
  const projectId = singleValue(query.projectId);
  if (projectId === undefined) redirect("/account/tokens");

  const workspaceId = singleValue(query.workspace);
  if (workspaceId === undefined) redirect("/workspaces");

  redirect(
    `/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/settings/tokens`
  );
}

function singleValue(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
