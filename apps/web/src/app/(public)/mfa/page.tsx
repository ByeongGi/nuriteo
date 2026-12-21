import { getMfaStatus } from "@/services/mfa/api.ts";

import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import {
  isExplicitlySignedOut,
  safeRequestReference
} from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).publicPages.mfa.metadataTitle };
}

export default async function LegacyMfaPage() {
  let status: Awaited<ReturnType<typeof getMfaStatus>>;
  try {
    status = await getMfaStatus(await createServerApiClient());
  } catch (error) {
    if (isExplicitlySignedOut(error)) redirect(signInHref("/mfa"));
    const m = (await getMessages()).publicPages.mfa;
    return (
      <EntryUnavailable
        title={m.loadFailedTitle}
        description={m.loadFailedDescription}
        reference={safeRequestReference(error)}
        retryHref="/mfa"
      />
    );
  }

  redirect(status.data.localAccount && !status.data.enrolled ? "/mfa/setup" : "/mfa/challenge");
}

