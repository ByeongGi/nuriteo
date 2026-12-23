"use client";

import { ErrorView } from "#src/app/_components/error-view.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

interface StudioErrorProps {
  readonly error: Error & { readonly digest?: string };
  readonly reset: () => void;
}

export default function StudioError({ error, reset }: StudioErrorProps) {
  const t = useMessages();
  const reference = error.digest && /^[A-Za-z0-9_-]{1,128}$/u.test(error.digest) ? error.digest : undefined;
  return (
    <ErrorView homeHref="/workspaces" homeLabel={t.errors.backToWorkspaces} onRetry={reset} reference={reference} />
  );
}
