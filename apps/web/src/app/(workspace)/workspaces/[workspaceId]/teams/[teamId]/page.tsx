import { redirect } from "next/navigation";

/** Members are the first tab of a team. */
export default async function TeamPage({
  params
}: {
  readonly params: Promise<{ teamId: string; workspaceId: string }>;
}) {
  const { teamId, workspaceId } = await params;
  redirect(`/workspaces/${encodeURIComponent(workspaceId)}/teams/${encodeURIComponent(teamId)}/members`);
}
