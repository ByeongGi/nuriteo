import type { Metadata } from "next";

import { NewGitProvider } from "@/app/(admin)/admin/integrations/git/_components/provider-console.tsx";

export const metadata: Metadata = { title: "Git 제공자 추가" };

export default function NewGitProviderPage() {
  return <NewGitProvider />;
}
