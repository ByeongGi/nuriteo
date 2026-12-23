import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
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

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.help.title };
}

export default async function HelpPage() {
  const m = (await getMessages()).accountPages.help;
  const userId = await currentUserId();
  return (
    <Page>
      <PageHeader description={m.description} title={m.title} />
      <nav aria-label={m.topicsLabel}>
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3 p-0">
          {HELP_PAGES.map((page) => (
            <li key={page.slug}>
              <Link
                className="grid h-full gap-1 rounded-xl border border-border bg-surface p-4 no-underline transition-colors hover:border-strong-border hover:bg-hover"
                href={helpPageHref(page.slug)}
              >
                <span className="text-sm font-semibold text-foreground">{page.title}</span>
                <span className="line-clamp-3 text-sm text-muted-foreground">{page.summary}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {userId === undefined ? null : (
        <Panel description={m.tourDescription} title={m.tourTitle}>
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
