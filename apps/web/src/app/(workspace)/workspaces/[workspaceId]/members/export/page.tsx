import { redirect } from "next/navigation";

/** The export is now an action on the member list. Old bookmarks land there. */
export default async function LegacyMemberExportPage({
  params
}: {
  readonly params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  redirect(`/workspaces/${encodeURIComponent(workspaceId)}/members`);
}
