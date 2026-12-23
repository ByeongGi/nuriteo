import { redirect } from "next/navigation";

/** The member screen now changes roles. Old bookmarks land there. */
export default async function LegacyMemberRolePage({
  params
}: {
  readonly params: Promise<{ userId: string; workspaceId: string }>;
}) {
  const { userId, workspaceId } = await params;
  redirect(`/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`);
}
