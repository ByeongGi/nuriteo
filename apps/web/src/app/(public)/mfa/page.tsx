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

export const metadata: Metadata = { title: "계정 보안" };

export default async function LegacyMfaPage() {
  let status: Awaited<ReturnType<typeof getMfaStatus>>;
  try {
    status = await getMfaStatus(await createServerApiClient());
  } catch (error) {
    if (isExplicitlySignedOut(error)) redirect(signInHref("/mfa"));
    return (
      <EntryUnavailable
        title="보안 설정을 불러오지 못했습니다"
        description="2단계 인증 설정은 바뀌지 않았습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/mfa"
      />
    );
  }

  redirect(status.data.localAccount && !status.data.enrolled ? "/mfa/setup" : "/mfa/challenge");
}

