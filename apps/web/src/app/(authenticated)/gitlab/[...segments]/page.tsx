import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
import { OpenRepositoryScreen } from "@/app/(authenticated)/_components/open-repository-screen.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.openRepository.gitlabTitle };
}

export default async function GitLabRepositoryPage({ params }: Readonly<{ params: Promise<{ segments: string[] }> }>) {
  const { segments } = await params;
  return <OpenRepositoryScreen host="gitlab" segments={segments} />;
}
