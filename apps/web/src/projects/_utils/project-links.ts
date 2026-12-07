import type { ProjectListState } from "@nuriteo/api-client";

export function projectHref(scope: string, state: ProjectListState): string {
  const query = new URLSearchParams({ state });
  return `/workspaces/${encodeURIComponent(scope)}?${query.toString()}`;
}

export function projectDetailHref(scope: string, state: ProjectListState, projectId: string): string {
  return `/workspaces/${encodeURIComponent(scope)}/projects/${encodeURIComponent(projectId)}/settings/general?${new URLSearchParams({ state }).toString()}`;
}

export function projectStudioHref(scope: string, projectId: string): string {
  return `/workspaces/${encodeURIComponent(scope)}/projects/${encodeURIComponent(projectId)}/studio`;
}
