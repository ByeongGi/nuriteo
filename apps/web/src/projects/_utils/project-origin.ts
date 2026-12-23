import type { ProjectOrigin, Workspace } from "@nuriteo/api-client";

import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export interface ProjectOriginSummary {
  /** Where the viewer can open the source, or null when it is gone or no longer readable. */
  readonly href: string | null;
  readonly label: string;
}

export function projectOriginSummary(
  origin: ProjectOrigin,
  workspaces: readonly Workspace[],
  t: Pick<Messages, "projectPanels"> = ko
): ProjectOriginSummary {
  const o = t.projectPanels.origin;
  if (origin.kind === "published-example") {
    const publicId = origin.sourcePublicId;
    const name = origin.sourceName ?? o.publishedExample;
    const version = origin.sourceVersionNumber;
    if (publicId === null) return { href: null, label: name };
    return {
      href:
        version === null
          ? `/examples/${encodeURIComponent(publicId)}`
          : `/examples/${encodeURIComponent(publicId)}/versions/${version}`,
      label: version === null ? name : formatMessage(o.versionLabel, { name, version })
    };
  }
  const label = origin.sourceName ?? o.sourceProject;
  const source = origin.sourceProject;
  if (source === null) return { href: null, label };
  const workspace = workspaces.find((item) => item.ownerType === source.ownerType && item.ownerId === source.ownerId);
  return {
    href:
      workspace === undefined
        ? null
        : `/workspaces/${encodeURIComponent(workspace.storageScopeId)}/projects/${encodeURIComponent(source.id)}/studio`,
    label
  };
}
