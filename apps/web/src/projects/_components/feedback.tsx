import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

const feedbackStyles = tv({
  base: "m-0 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm",
  variants: {
    tone: {
      error: "border-danger/30 bg-danger-subtle text-danger",
      success: "border-success/30 bg-success-subtle text-success"
    }
  }
});

/** Result of the action next to it. Errors interrupt screen readers, successes wait. */
export function Feedback({
  action,
  children,
  tone
}: Readonly<{
  action?: ReactNode;
  children: ReactNode;
  tone: "error" | "success";
}>) {
  return (
    <div className={feedbackStyles({ tone })} role={tone === "error" ? "alert" : "status"}>
      <span className="min-w-0">{children}</span>
      {action}
    </div>
  );
}
