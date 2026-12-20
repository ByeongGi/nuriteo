import { ApiError } from "@/services/http/api.ts";
import { getSharedProject, isProjectShareToken } from "@/services/project-sharing/api.ts";

import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { SystemState } from "#src/app/_components/system-state.tsx";
import { signInHref } from "#src/app/(public)/sign-in/_utils/return-to.ts";
import { SharedProjectScreen } from "#src/app/(public)/share/_components/shared-project-screen.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { previewOriginConfiguration } from "#src/lib/preview/config.ts";

// A share link is a bearer credential: never cache or index the page, and keep the URL out of referrers.
export const metadata: Metadata = {
  referrer: "no-referrer",
  robots: { follow: false, index: false },
  title: "공유된 프로젝트"
};
export const dynamic = "force-dynamic";

interface Props {
  readonly params: Promise<{ readonly token: string }>;
}

export default async function SharedProjectPage({ params }: Props) {
  const { token } = await params;
  if (!isProjectShareToken(token)) notFound();
  const returnTo = `/share/${token}`;
  try {
    // The request-scoped client forwards the session cookie, so organization-only links resolve for members.
    const { data: project } = await getSharedProject(await createServerApiClient(), { token });
    return <SharedProjectScreen previewConfiguration={previewOriginConfiguration()} project={project} token={token} />;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return (
        <SystemState
          actions={<Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href={signInHref(returnTo)}>로그인하고 보기</Link>}
          description="이 프로젝트는 조직 멤버에게만 공유되었습니다. 조직 계정으로 로그인하면 바로 이 화면으로 돌아옵니다."
          title="로그인이 필요합니다"
        />
      );
    }
    if (error instanceof ApiError && error.status === 404) {
      return (
        <SystemState
          actions={<Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href="/">홈으로 가기</Link>}
          description="링크가 폐기되었거나 만료되었습니다. 조직 멤버에게만 공유된 링크라면 그 조직 계정으로 로그인해야 합니다. 공유한 사람에게 새 링크를 요청하세요."
          title="공유 링크를 열 수 없습니다"
        />
      );
    }
    return (
      <EntryUnavailable
        description="서버가 잠시 응답하지 않습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref={returnTo}
        title="공유된 프로젝트를 불러오지 못했습니다"
      />
    );
  }
}
