import type { Metadata } from "next";

import { OpenRepositoryScreen } from "@/app/(authenticated)/_components/open-repository-screen.tsx";

export const metadata: Metadata = { title: "GitLab 저장소 열기" };

export default async function GitLabRepositoryPage({ params }: Readonly<{ params: Promise<{ segments: string[] }> }>) {
  const { segments } = await params;
  return <OpenRepositoryScreen host="gitlab" segments={segments} />;
}
