"use client";

import { ErrorView } from "#src/app/_components/error-view.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export default function ExamplesError({ reset }: { readonly reset: () => void }) {
  const t = useMessages();
  return <ErrorView homeHref="/examples" homeLabel={t.publicPages.examples.goToExamples} onRetry={reset} />;
}
