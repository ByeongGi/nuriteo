import type { Metadata } from "next";

import { loadMfaRoute } from "@/app/(public)/mfa/_utils/load-mfa-route.ts";
import { MfaChallenge } from "@/app/(public)/mfa/_components/security.tsx";
import { EntryUnavailable } from "@/app/_components/entry-unavailable.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  const m = (await getMessages()).publicPages.mfa;
  return { description: m.challengeMetadataDescription, title: m.challengeMetadataTitle };
}

export default async function MfaChallengePage() {
  const route = await loadMfaRoute("challenge");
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
  return <MfaChallenge status={route.status} />;
}
