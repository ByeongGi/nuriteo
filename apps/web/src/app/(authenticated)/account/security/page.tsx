import { getMfaStatus } from "@/services/mfa/api.ts";

import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { AccountSecurity } from "@/app/(public)/mfa/_components/security.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).account.securityMetadataTitle };
}

export default async function AccountSecurityPage() {
  try {
    const status = await getMfaStatus(await createServerApiClient());
    return <AccountSecurity status={status.data} />;
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 401) {
      redirect(signInHref("/account/security"));
    }
    const t = await getMessages();
    return (
      <EntryUnavailable
        embedded
        title={t.account.securityUnavailableTitle}
        description={t.account.securityUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/account/security"
      />
    );
  }
}

