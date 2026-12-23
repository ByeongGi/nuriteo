"use client";

import type { ReactNode } from "react";

/** Heading of one tab on a page whose h1 names the subject. */
export function SectionHeader({
  actions,
  description,
  title
}: Readonly<{
  actions?: ReactNode;
  description?: ReactNode;
  title: string;
}>) {
  return (
    <header data-slot="section-header" className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="grid min-w-0 max-w-2xl gap-0.5">
        <h2 className="m-0 text-lg font-semibold text-foreground">{title}</h2>
        {description === undefined ? null : (
          <p className="m-0 text-sm text-muted-foreground text-pretty">{description}</p>
        )}
      </div>
      {actions === undefined ? null : <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
