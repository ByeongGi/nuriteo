import { listAccessTokens } from "@/services/access-tokens/api.ts";

import type { Metadata } from "next";

import { AccessTokenConsole } from "@/app/(authenticated)/account/tokens/_components/token-console.tsx";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).account.tokensMetadataTitle };
}

export default async function AccountTokensPage() {
  const target = { kind: "personal" as const };
  try {
    const result = await listAccessTokens(await createServerApiClient(), target);
    return <AccessTokenConsole initialTokens={result.data} target={target} />;
  } catch (error) {
    const t = await getMessages();
    return (
      <EntryUnavailable
        embedded
        title={t.account.tokensUnavailableTitle}
        description={t.account.tokensUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/account/tokens"
      />
    );
  }
}

