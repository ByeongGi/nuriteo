import { redirect } from "next/navigation";

/** Deletion is now part of the team settings. Old bookmarks land there. */
export default async function LegacyTeamDeletePage({
  params
}: {
  readonly params: Promise<{ teamId: string; workspaceId: string }>;
}) {
  const { teamId, workspaceId } = await params;
  redirect(`/workspaces/${encodeURIComponent(workspaceId)}/teams/${encodeURIComponent(teamId)}/settings`);
}
