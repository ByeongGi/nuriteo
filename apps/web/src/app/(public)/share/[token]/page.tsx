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
import { getMessages } from "#src/i18n/server.ts";

// A share link is a bearer credential: never cache or index the page, and keep the URL out of referrers.
export async function generateMetadata(): Promise<Metadata> {
  return {
    referrer: "no-referrer",
    robots: { follow: false, index: false },
    title: (await getMessages()).publicPages.share.metadataTitle
  };
}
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
    const s = (await getMessages()).publicPages.share;
    if (error instanceof ApiError && error.status === 401) {
      return (
        <SystemState
          actions={
            <Link
              className={buttonVariants({ className: "no-underline", variant: "primary" })}
              href={signInHref(returnTo)}
            >
              {s.signInAndView}
            </Link>
          }
          description={s.signInRequiredDescription}
          title={s.signInRequiredTitle}
        />
      );
    }
    if (error instanceof ApiError && error.status === 404) {
      return (
        <SystemState
          actions={
            <Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href="/">
              {s.goHome}
            </Link>
          }
          description={s.linkUnavailableDescription}
          title={s.linkUnavailableTitle}
        />
      );
    }
    return (
      <EntryUnavailable
        description={s.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref={returnTo}
        title={s.unavailableTitle}
      />
    );
  }
}
