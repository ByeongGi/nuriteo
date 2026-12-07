import { listAccessTokens } from "@/services/access-tokens/api.ts";

import type { Metadata } from "next";

import { AccessTokenConsole } from "@/app/(authenticated)/account/tokens/_components/token-console.tsx";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "개인 토큰" };

export default async function AccountTokensPage() {
  const target = { kind: "personal" as const };
  try {
    const result = await listAccessTokens(await createServerApiClient(), target);
    return <AccessTokenConsole initialTokens={result.data} target={target} />;
  } catch (error) {
    return (
      <EntryUnavailable
        embedded
        title="토큰을 불러오지 못했습니다"
        description="만들어 둔 토큰은 그대로 작동합니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/account/tokens"
      />
    );
  }
}

