import type { Metadata } from "next";

import { LanguageSelector } from "#src/components/language-selector.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).account.languageMetadataTitle };
}

/** The language is a browser preference kept in a cookie, like the theme: the account API has no profile settings. */
export default async function AccountLanguagePage() {
  const t = await getMessages();
  return (
    <Panel description={t.language.description} title={t.language.title}>
      <LanguageSelector className="max-w-xs" />
    </Panel>
  );
}
