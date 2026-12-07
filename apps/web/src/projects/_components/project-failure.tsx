"use client";

import { Button } from "@/components/ui/button.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

/** Offers the latest server state when someone else changed the Project or the outcome is unknown. */
export function ProjectFailure({ error, needsReconciliation, onReconcile }: Readonly<{
  error: string | undefined;
  needsReconciliation: boolean;
  onReconcile: () => void;
}>) {
  if (error === undefined) return null;
  return (
    <Feedback action={needsReconciliation ? <Button onClick={onReconcile}>최신 프로젝트 불러오기</Button> : undefined} tone="error">
      {error}
    </Feedback>
  );
}
