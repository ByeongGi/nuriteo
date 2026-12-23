"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

/** Offers the latest server state when someone else changed the Project or the outcome is unknown. */
export function ProjectFailure({
  error,
  needsReconciliation,
  onReconcile
}: Readonly<{
  error: string | undefined;
  needsReconciliation: boolean;
  onReconcile: () => void;
}>) {
  const reloadLabel = useMessages().projectPanels.common.reloadLatestProject;
  if (error === undefined) return null;
  return (
    <Feedback
      action={needsReconciliation ? <Button onClick={onReconcile}>{reloadLabel}</Button> : undefined}
      tone="error"
    >
      {error}
    </Feedback>
  );
}
