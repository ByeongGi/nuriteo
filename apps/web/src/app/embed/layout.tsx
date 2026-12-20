import type { ReactNode } from "react";

/** Embedded pages fill their iframe; the app's own navigation stays out. */
export default function EmbedLayout({ children }: Readonly<{ children: ReactNode }>) {
  return <div className="h-dvh min-w-0 overflow-hidden bg-background text-foreground">{children}</div>;
}
