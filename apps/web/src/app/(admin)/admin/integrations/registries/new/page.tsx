import type { Metadata } from "next";

import { NewRegistry } from "@/app/(admin)/admin/integrations/registries/_components/registry-console.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.integrationsRegistriesNew.title };
}

export default function NewRegistryPage() {
  return <NewRegistry />;
}
