import { getMfaStatus } from "@/services/mfa/api.ts";

import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { AccountSecurity } from "@/app/(public)/mfa/_components/security.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "계정 보안" };

export default async function AccountSecurityPage() {
  try {
    const status = await getMfaStatus(await createServerApiClient());
    return <AccountSecurity status={status.data} />;
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 401) {
      redirect(signInHref("/account/security"));
    }
    return (
      <EntryUnavailable
        embedded
        title="보안 설정을 불러오지 못했습니다"
        description="계정과 2단계 인증 설정은 바뀌지 않았습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/account/security"
      />
    );
  }
}

