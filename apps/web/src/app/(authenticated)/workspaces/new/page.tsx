import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
import { redirect } from "next/navigation";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.legacy.newWorkspaceTitle };
}

export default function NewWorkspacePage() {
  redirect("/workspaces/new/organization");
}
