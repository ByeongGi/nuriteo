import type { Metadata } from "next";

import { NewGitProvider } from "@/app/(admin)/admin/integrations/git/_components/provider-console.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.integrationsGitNew.title };
}

export default function NewGitProviderPage() {
  return <NewGitProvider />;
}
