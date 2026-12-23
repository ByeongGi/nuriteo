"use client";

import Link from "next/link";

import { useMessages } from "#src/i18n/i18n-provider.tsx";

import type { ProjectOriginSummary } from "@/projects/_utils/project-origin.ts";

/** "Original: …" with a link when the viewer can still open the source. */
export function ProjectOriginLabel({
  className,
  showPrefix = true,
  summary
}: Readonly<{
  className?: string;
  showPrefix?: boolean;
  summary: ProjectOriginSummary;
}>) {
  const o = useMessages().projectPanels.origin;
  return (
    <span className={className}>
      {showPrefix ? <span className="text-muted-foreground">{o.prefix}</span> : null}
      {summary.href === null ? (
        <span title={o.unavailable}>{summary.label}</span>
      ) : (
        <Link className="text-link underline-offset-4 hover:underline" href={summary.href}>
          {summary.label}
        </Link>
      )}
    </span>
  );
}
