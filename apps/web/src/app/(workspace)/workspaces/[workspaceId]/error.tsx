"use client";

import { ErrorView } from "#src/app/_components/error-view.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export default function WorkspaceError({
  error,
  reset
}: Readonly<{ error: Error & { digest?: string }; reset: () => void }>) {
  const t = useMessages();
  const reference = error.digest && /^[A-Za-z0-9_-]{1,128}$/u.test(error.digest) ? error.digest : undefined;
  return (
    <ErrorView homeHref="/workspaces" homeLabel={t.errors.backToWorkspaceList} onRetry={reset} reference={reference} />
  );
}
