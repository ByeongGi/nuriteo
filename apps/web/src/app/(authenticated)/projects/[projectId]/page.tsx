import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
import { redirect } from "next/navigation";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.legacy.projectsTitle };
}

interface Props {
  readonly params: Promise<{ projectId: string }>;
  readonly searchParams: Promise<{ workspace?: string | string[] }>;
}

/** Legacy default Project entry. The canonical default experience is Studio. */
export default async function LegacyProjectPage({ params, searchParams }: Props) {
  const [{ projectId }, query] = await Promise.all([params, searchParams]);
  const workspaceId = typeof query.workspace === "string" ? query.workspace : undefined;
  if (workspaceId === undefined || workspaceId.length === 0) redirect("/workspaces");

  redirect(
    `/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/studio`
  );
}
