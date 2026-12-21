import type { Metadata } from "next";

import { loadMfaRoute } from "@/app/(public)/mfa/_utils/load-mfa-route.ts";
import { MfaSetup } from "@/app/(public)/mfa/_components/security.tsx";
import { EntryUnavailable } from "@/app/_components/entry-unavailable.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  const m = (await getMessages()).publicPages.mfa;
  return { description: m.setupMetadataDescription, title: m.setupMetadataTitle };
}

export default async function MfaSetupPage() {
  const route = await loadMfaRoute("setup");
  if (route.kind === "unavailable") {
    return (
      <EntryUnavailable
        description={route.description}
        reference={route.reference}
        retryHref={route.retryHref}
        title={route.title}
      />
    );
  }
  return <MfaSetup displayName={route.displayName} status={route.status} />;
}
