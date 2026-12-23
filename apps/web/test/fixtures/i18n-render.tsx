// Bundled by test/i18n/i18n.test.ts and run in plain Node (no react-server condition): renders
// migrated client components under each locale's provider and prints the markup as JSON.
import { renderToStaticMarkup } from "react-dom/server";

import { ErrorView } from "#src/app/_components/error-view.tsx";
import { NotFoundState } from "#src/app/_components/system-state.tsx";
import { ThemeSelector } from "#src/components/theme-selector.tsx";
import { I18nProvider } from "#src/i18n/i18n-provider.tsx";
import { LOCALES } from "#src/i18n/locale.ts";
import { messagesFor } from "#src/i18n/messages/index.ts";
import { ProjectTemplatePicker } from "#src/projects/_components/project-template-picker.tsx";

const markup = Object.fromEntries(
  LOCALES.map((locale) => [
    locale,
    renderToStaticMarkup(
      <I18nProvider locale={locale} messages={messagesFor(locale)}>
        <ErrorView onRetry={() => undefined} reference="ref-123" />
        <NotFoundState />
        <ThemeSelector initialMode="dark" />
        <ProjectTemplatePicker disabled={false} />
      </I18nProvider>
    )
  ])
);
// Without a provider a component falls back to the Korean source text.
markup.fallback = renderToStaticMarkup(<ErrorView onRetry={() => undefined} />);

process.stdout.write(JSON.stringify(markup));
