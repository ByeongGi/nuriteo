import type { Metadata } from "next";

import { NewRegistry } from "@/app/(admin)/admin/integrations/registries/_components/registry-console.tsx";

export const metadata: Metadata = { title: "패키지 저장소 추가" };

export default function NewRegistryPage() {
  return <NewRegistry />;
}
