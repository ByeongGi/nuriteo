import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

const noticeStyles = tv({
  base: "m-0 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm",
  variants: {
    tone: {
      danger: "border-danger/30 bg-danger/10 text-danger",
      neutral: "border-border bg-subtle text-foreground",
      success: "border-success/30 bg-success-subtle text-foreground",
      warning: "border-warning/30 bg-warning/10 text-foreground"
    }
  }
});

const noticeRoles = { danger: "alert", neutral: undefined, success: "status", warning: undefined } as const;

/** `area` names the part of the screen that started the change, so the result appears beside it. */
export interface AreaFeedback<Area extends string> {
  readonly area: Area;
  readonly error: boolean;
  readonly text: string;
}

export function AdminNotice({
  action,
  children,
  tone
}: {
  readonly action?: ReactNode;
  readonly children: ReactNode;
  readonly tone: "danger" | "neutral" | "success" | "warning";
}) {
  return (
    <div className={noticeStyles({ tone })} role={noticeRoles[tone]}>
      <span className="min-w-0 flex-1 basis-56 text-pretty">{children}</span>
      {action}
    </div>
  );
}

export function AdminResultNotice({
  action,
  result
}: {
  readonly action?: ReactNode;
  readonly result: { readonly error: boolean; readonly text: string } | undefined;
}) {
  if (result === undefined) return null;
  return (
    <AdminNotice action={action} tone={result.error ? "danger" : "success"}>
      {result.text}
    </AdminNotice>
  );
}

export function AdminAreaNotice<Area extends string>({
  area,
  feedback
}: {
  readonly area: NoInfer<Area>;
  readonly feedback: AreaFeedback<Area> | undefined;
}) {
  if (feedback?.area !== area) return null;
  return <AdminResultNotice result={feedback} />;
}
