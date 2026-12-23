"use client";

import Link from "next/link";

import { SystemState } from "#src/app/_components/system-state.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { Button } from "#src/components/ui/button.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

interface ErrorViewProps {
  readonly homeHref?: string | undefined;
  readonly homeLabel?: string | undefined;
  readonly onRetry: () => void;
  readonly reference?: string | undefined;
}

export function ErrorView({ homeHref = "/", homeLabel, onRetry, reference }: ErrorViewProps) {
  const t = useMessages();
  return (
    <SystemState
      actions={
        <>
          <Button variant="primary" onClick={onRetry}>
            {t.common.retry}
          </Button>
          <Link className={buttonVariants({ className: "no-underline", variant: "ghost" })} href={homeHref}>
            {homeLabel ?? t.errors.goHome}
          </Link>
        </>
      }
      alert
      description={t.errors.loadFailedDescription}
      reference={reference}
      title={t.errors.loadFailedTitle}
    />
  );
}
