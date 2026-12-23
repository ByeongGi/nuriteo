import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

const messageStyles = tv({
  base: "grid gap-1 rounded-lg px-4 py-3 text-sm leading-relaxed [word-break:keep-all] [&_p]:m-0",
  variants: {
    tone: {
      danger: "bg-danger-subtle text-danger",
      info: "bg-info-subtle text-info",
      success: "bg-success-subtle text-success",
      warning: "bg-warning-subtle text-warning"
    }
  }
});

/** Says what just happened next to the control that caused it. Failures interrupt; the rest wait their turn. */
export function SystemStateMessage({
  children,
  id,
  tone
}: Readonly<{
  children: ReactNode;
  id?: string;
  tone: "danger" | "info" | "success" | "warning";
}>) {
  return (
    <div className={messageStyles({ tone })} id={id} role={tone === "danger" ? "alert" : "status"}>
      {children}
    </div>
  );
}

/** The outcome of the last action, or nothing before one ran. */
export function SystemStateFeedback({
  feedback
}: Readonly<{
  feedback: { readonly error: boolean; readonly text: string } | undefined;
}>) {
  if (feedback === undefined) return null;
  return <SystemStateMessage tone={feedback.error ? "danger" : "success"}>{feedback.text}</SystemStateMessage>;
}
