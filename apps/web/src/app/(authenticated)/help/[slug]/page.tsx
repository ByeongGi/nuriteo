import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { formatMessage } from "#src/i18n/format.ts";
import { getMessages } from "#src/i18n/server.ts";
import { HelpNavigation } from "@/app/(authenticated)/help/_components/help-navigation.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { HelpArticle } from "@/help/help-article.tsx";
import { HELP_PAGES } from "@/help/help-content.generated.ts";
import { parseHelpMarkdown } from "@/help/help-markdown.ts";

interface Props {
  readonly params: Promise<{ slug: string }>;
}

function findPage(slug: string) {
  return HELP_PAGES.find((page) => page.slug === slug);
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = findPage((await params).slug);
  const m = (await getMessages()).accountPages.help;
  return { title: page === undefined ? m.title : formatMessage(m.topicTitle, { title: page.title }) };
}

export default async function HelpTopicPage({ params }: Props) {
  const page = findPage((await params).slug);
  if (page === undefined) notFound();
  const document = parseHelpMarkdown(page.markdown);
  const m = (await getMessages()).accountPages.help;

  return (
    <Page>
      <PageHeader back={{ href: "/help", label: m.title }} title={document.title} />
      <div className="grid grid-cols-[13rem_minmax(0,1fr)] items-start gap-6 max-[60rem]:grid-cols-1">
        <HelpNavigation current={page.slug} />
        <Panel>
          <article aria-label={document.title}>
            <HelpArticle blocks={document.blocks} />
          </article>
        </Panel>
      </div>
    </Page>
  );
}
