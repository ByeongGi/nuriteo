import { redirect } from "next/navigation";

/** The member screen now removes members. Old bookmarks land there. */
export default async function LegacyMemberRemovePage({
  params
}: {
  readonly params: Promise<{ userId: string; workspaceId: string }>;
}) {
  const { userId, workspaceId } = await params;
  redirect(`/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`);
}
