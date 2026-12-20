import Link from "next/link";

import type { ProjectOriginSummary } from "@/projects/_utils/project-origin.ts";

/** "원본: …" with a link when the viewer can still open the source. */
export function ProjectOriginLabel({ className, showPrefix = true, summary }: Readonly<{
  className?: string;
  showPrefix?: boolean;
  summary: ProjectOriginSummary;
}>) {
  return (
    <span className={className}>
      {showPrefix ? <span className="text-muted-foreground">원본: </span> : null}
      {summary.href === null
        ? <span title="원본이 삭제되었거나 지금은 볼 권한이 없습니다.">{summary.label}</span>
        : <Link className="text-link underline-offset-4 hover:underline" href={summary.href}>{summary.label}</Link>}
    </span>
  );
}
