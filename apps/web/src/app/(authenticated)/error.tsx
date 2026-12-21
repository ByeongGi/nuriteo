"use client";

import { ErrorView } from "#src/app/_components/error-view.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

interface AuthenticatedErrorProps {
  readonly error: Error & { readonly digest?: string };
  readonly reset: () => void;
}

export default function AuthenticatedError({ error, reset }: AuthenticatedErrorProps) {
  const t = useMessages();
  const reference = error.digest && /^[A-Za-z0-9_-]{1,128}$/u.test(error.digest)
    ? error.digest
    : undefined;
  return <ErrorView homeHref="/workspaces" homeLabel={t.errors.goToWorkspaces} onRetry={reset} reference={reference} />;
}
