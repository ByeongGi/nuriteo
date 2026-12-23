import {
  DEFAULT_PREVIEW_VIEWPORT,
  parsePreviewViewport,
  type PreviewViewport
} from "@/projects/studio/_utils/preview-viewport.ts";

const STORAGE_PREFIX = "nuriteo:studio-preview-viewport:v1";

/** Each project remembers its own preview size, in this browser only. */
function storageKey(workspaceScope: string, projectId: string): string {
  return `${STORAGE_PREFIX}:${workspaceScope}:${projectId}`;
}

export function readPreviewViewport(workspaceScope: string, projectId: string): PreviewViewport {
  if (typeof globalThis.localStorage === "undefined") return DEFAULT_PREVIEW_VIEWPORT;
  try {
    return parsePreviewViewport(globalThis.localStorage.getItem(storageKey(workspaceScope, projectId)));
  } catch {
    return DEFAULT_PREVIEW_VIEWPORT;
  }
}

export function writePreviewViewport(workspaceScope: string, projectId: string, viewport: PreviewViewport): void {
  if (typeof globalThis.localStorage === "undefined") return;
  try {
    globalThis.localStorage.setItem(storageKey(workspaceScope, projectId), JSON.stringify(viewport));
  } catch {
    // Storage full or blocked: the size still applies for this visit.
  }
}
