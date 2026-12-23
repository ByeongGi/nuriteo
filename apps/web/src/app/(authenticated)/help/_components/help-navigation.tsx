import Link from "next/link";

import { HELP_PAGES } from "@/help/help-content.generated.ts";
import { helpPageHref } from "@/help/help-links.ts";
import { getMessages } from "@/i18n/server.ts";

/** The list of help pages beside an article. */
export async function HelpNavigation({ current }: Readonly<{ current: string }>) {
  const m = (await getMessages()).accountPages.help;
  return (
    <nav aria-label={m.tocLabel} className="sticky top-8 grid content-start gap-0.5 self-start max-[60rem]:static">
      <Link
        className="rounded-md px-3 py-2 text-sm font-medium text-muted-foreground no-underline hover:bg-hover hover:text-foreground"
        href="/help"
      >
        {m.home}
      </Link>
      {HELP_PAGES.map((page) => (
        <Link
          aria-current={page.slug === current ? "page" : undefined}
          className="rounded-md px-3 py-2 text-sm text-muted-foreground no-underline hover:bg-hover hover:text-foreground aria-[current=page]:bg-selected aria-[current=page]:font-semibold aria-[current=page]:text-foreground"
          href={helpPageHref(page.slug)}
          key={page.slug}
        >
          {page.title}
        </Link>
      ))}
    </nav>
  );
}
