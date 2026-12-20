import type { ProjectOrigin, Workspace } from "@nuriteo/api-client";

export interface ProjectOriginSummary {
  /** Where the viewer can open the source, or null when it is gone or no longer readable. */
  readonly href: string | null;
  readonly label: string;
}

export function projectOriginSummary(origin: ProjectOrigin, workspaces: readonly Workspace[]): ProjectOriginSummary {
  if (origin.kind === "published-example") {
    const publicId = origin.sourcePublicId;
    const name = origin.sourceName ?? "공개 예제";
    const version = origin.sourceVersionNumber;
    if (publicId === null) return { href: null, label: name };
    return {
      href: version === null
        ? `/examples/${encodeURIComponent(publicId)}`
        : `/examples/${encodeURIComponent(publicId)}/versions/${version}`,
      label: version === null ? name : `${name} · 버전 ${version}`
    };
  }
  const label = origin.sourceName ?? "원본 프로젝트";
  const source = origin.sourceProject;
  if (source === null) return { href: null, label };
  const workspace = workspaces.find((item) => item.ownerType === source.ownerType && item.ownerId === source.ownerId);
  return {
    href: workspace === undefined
      ? null
      : `/workspaces/${encodeURIComponent(workspace.storageScopeId)}/projects/${encodeURIComponent(source.id)}/studio`,
    label
  };
}
