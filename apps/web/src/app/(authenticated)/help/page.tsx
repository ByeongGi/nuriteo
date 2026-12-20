import type { Metadata } from "next";
import Link from "next/link";
import { unstable_rethrow } from "next/navigation";

import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { HELP_PAGES } from "@/help/help-content.generated.ts";
import { helpPageHref } from "@/help/help-links.ts";
import { StudioTourReset } from "@/help/studio-tour-reset.tsx";
import { getCurrentUser } from "@/services/session/api.ts";

export const metadata: Metadata = { title: "도움말" };

export default async function HelpPage() {
  const userId = await currentUserId();
  return (
    <Page>
      <PageHeader description="NURITEO로 프로젝트를 만들고, 브라우저에서 편집하고 실행하고, 저장하고 공유하는 방법입니다." title="도움말" />
      <nav aria-label="도움말 주제">
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3 p-0">
          {HELP_PAGES.map((page) => (
            <li key={page.slug}>
              <Link className="grid h-full gap-1 rounded-xl border border-border bg-surface p-4 no-underline transition-colors hover:border-strong-border hover:bg-hover" href={helpPageHref(page.slug)}>
                <span className="text-sm font-semibold text-foreground">{page.title}</span>
                <span className="line-clamp-3 text-sm text-muted-foreground">{page.summary}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {userId === undefined ? null : (
        <Panel description="처음 Studio를 열 때 나온 안내를 다시 볼 수 있습니다." title="Studio 둘러보기">
          <StudioTourReset userId={userId} />
        </Panel>
      )}
    </Page>
  );
}

/** The tour is kept per user, so resetting it needs the user's id; the page works without it. */
async function currentUserId(): Promise<string | undefined> {
  try {
    return (await getCurrentUser(await createServerApiClient())).data.user.id;
  } catch (error) {
    unstable_rethrow(error);
    return undefined;
  }
}
