"use client";

import { ErrorView } from "@/app/_components/error-view.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export default function ActivationError({ reset }: { readonly reset: () => void }) {
  const t = useMessages();
  return <ErrorView homeHref="/sign-in" homeLabel={t.errors.goToSignIn} onRetry={reset} />;
}
