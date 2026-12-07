import { listOidcIdentities } from "@/services/oidc/api.ts";

import type { Metadata } from "next";

import { IdentityConnections } from "@/app/(authenticated)/account/identities/_components/identity-connections.tsx";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "연결된 로그인" };

export default async function AccountIdentitiesPage() {
  try {
    const identities = await listOidcIdentities(await createServerApiClient());
    return <IdentityConnections initialIdentities={identities.data} />;
  } catch (error) {
    return (
      <EntryUnavailable
        embedded
        title="연결된 로그인을 불러오지 못했습니다"
        description="계정 연결은 바뀌지 않았습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/account/identities"
      />
    );
  }
}

