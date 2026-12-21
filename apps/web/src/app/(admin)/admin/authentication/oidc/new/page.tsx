import type { Metadata } from "next";

import { NewOidcProvider } from "@/app/(admin)/admin/authentication/oidc/_components/provider-console.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.authenticationOidcNew.title };
}

export default function NewOidcProviderPage() {
  return <NewOidcProvider />;
}
