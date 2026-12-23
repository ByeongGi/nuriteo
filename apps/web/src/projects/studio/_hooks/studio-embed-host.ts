"use client";

import { useEffect, useRef } from "react";

import { startEmbedHost } from "@nuriteo/embed-sdk/host";
import { EmbedProtocolError } from "@nuriteo/embed-sdk/protocol";
import type { EmbedView, FsDiff, FsSnapshot, OriginAllowlist } from "@nuriteo/embed-sdk/protocol";

import { closeEditorFile, forgetEditorDraft } from "@/projects/studio/_utils/editor-tabs.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

/** How an /embed/ page runs the Studio. */
export interface StudioEmbed {
  /** Parent origins (besides this instance) allowed to drive the Studio over postMessage. */
  readonly allowlist: OriginAllowlist;
  /** The source cannot be saved (a published example or a share link): edits stay in the frame. */
  readonly readOnlySource: boolean;
  /** Where "Nuriteo에서 열기" goes. */
  readonly openHref: string;
}

/** Applies a view to the Studio's panels. */
export function applyStudioView(
  session: Pick<StudioShellSession, "setIsEditorOpen" | "setIsFocusMode" | "setIsPreviewOpen">,
  view: EmbedView
): void {
  session.setIsFocusMode(false);
  session.setIsEditorOpen(view !== "preview");
  session.setIsPreviewOpen(view !== "editor");
}

/** Opens files as tabs and shows the first, as `?file=a,b` does. */
export function openStudioFiles(
  session: StudioShellSession,
  paths: readonly string[],
  workspace = session.workspace
): void {
  const [first, ...rest] = paths;
  if (first === undefined) return;
  for (const path of rest.toReversed()) session.selectFile(path, workspace, "pin");
  session.selectFile(first, workspace, rest.length > 0 ? "pin" : "preview");
}

/** Answers the embed SDK (packages/embed-sdk) from inside the embedded Studio. */
export function useStudioEmbedHost(session: StudioShellSession): void {
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // The embed object is rebuilt on every render; the allowlist is the part that matters.
  const parentOrigins = session.embed?.allowlist;

  useEffect(() => {
    if (parentOrigins === undefined || globalThis.parent === globalThis.self) return undefined;
    const ownOrigin = globalThis.location.origin;
    const allowlist: OriginAllowlist = parentOrigins === "*" ? "*" : [ownOrigin, ...parentOrigins];
    return startEmbedHost({
      self: globalThis,
      parent: globalThis.parent,
      allowlist,
      parentOrigin: globalThis.location.ancestorOrigins?.[0],
      handlers: {
        writable: () => {
          const current = sessionRef.current;
          return !current.hasWorkspace || current.canWriteLocalDraft;
        },
        getFsSnapshot: () => snapshot(sessionRef.current),
        applyFsDiff: (diff) => applyDiff(sessionRef.current, diff),
        openFile: (paths) => {
          const current = sessionRef.current;
          const workspace = readyWorkspace(current);
          const missing = paths.find(
            (path) => !workspace.files.some((file) => file.path === path && file.kind === "text")
          );
          if (missing !== undefined) throw new EmbedProtocolError("NOT_FOUND", `no text file at ${missing}`);
          current.setIsEditorOpen(true);
          openStudioFiles(current, paths, workspace);
        },
        getPreviewUrl: () => sessionRef.current.isolatedPreviewUrl ?? null,
        setView: (view) => applyStudioView(sessionRef.current, view)
      }
    });
  }, [parentOrigins]);
}

function readyWorkspace(session: StudioShellSession) {
  const adapter = session.adapterRef.current;
  if (!session.hasWorkspace || adapter === undefined)
    throw new EmbedProtocolError("NOT_READY", "the project has not loaded yet");
  return adapter.workspace.getState();
}

function snapshot(session: StudioShellSession): FsSnapshot {
  const workspace = readyWorkspace(session);
  const files: Record<string, string> = {};
  for (const file of workspace.files) {
    if (file.kind === "text") files[file.path] = session.readWorkspaceText(file.path);
  }
  return files;
}

function applyDiff(session: StudioShellSession, diff: FsDiff): void {
  const adapter = session.adapterRef.current;
  readyWorkspace(session);
  if (adapter === undefined) return;
  if (!session.canWriteLocalDraft) throw new EmbedProtocolError("READ_ONLY", "you can only read this project");
  let tabs = session.editorTabsRef.current;
  let drafts = session.editorDraftsRef.current;
  let selected = session.selectedPathRef.current;
  try {
    for (const [path, content] of Object.entries(diff.create)) {
      const state = adapter.workspace.getState();
      const existing = state.files.find((file) => file.path === path);
      if (existing !== undefined) {
        session.setRuntime(adapter.workspace.writeText(path, content));
      } else {
        createParents(adapter.workspace, path);
        session.setRuntime(adapter.workspace.createText(path, content));
      }
      drafts = forgetEditorDraft(drafts, path);
      if (path === selected) session.showEditorText(content);
      session.hotUpdatePreviews(path, existing === undefined ? "create" : "content");
    }
    for (const path of diff.destroy) {
      const state = adapter.workspace.getState();
      const isFile = state.files.some((file) => file.path === path);
      const isDirectory = state.directories.includes(path);
      if (!isFile && !isDirectory) continue;
      session.setRuntime(isFile ? adapter.workspace.deleteText(path) : adapter.workspace.deletePath(path));
      drafts = forgetEditorDraft(drafts, path);
      for (const open of tabs.openPaths) {
        if (open === path || open.startsWith(`${path}/`)) tabs = closeEditorFile(tabs, open);
      }
      if (selected !== undefined && (selected === path || selected.startsWith(`${path}/`))) selected = undefined;
      session.hotUpdatePreviews(path, "delete");
    }
  } catch {
    throw new EmbedProtocolError("FAILED", "the files could not be changed; check the paths");
  } finally {
    session.editorDraftsRef.current = drafts;
    session.setEditorDrafts(drafts);
    session.editorTabsRef.current = tabs;
    session.setEditorTabs(tabs);
    session.setWorkspace(adapter.workspace.getState());
    session.setHasUnpublishedChanges(true);
    if (selected === undefined && session.selectedPathRef.current !== undefined) {
      const next = tabs.openPaths.at(-1);
      session.selectedPathRef.current = next;
      session.setSelectedPath(next);
      session.showEditorText(next === undefined ? "" : session.readBufferedText(adapter, next));
    }
  }
}

function createParents(
  workspace: NonNullable<StudioShellSession["adapterRef"]["current"]>["workspace"],
  path: string
): void {
  const segments = path.split("/").slice(0, -1);
  for (let index = 1; index <= segments.length; index += 1) {
    const directory = segments.slice(0, index).join("/");
    if (!workspace.getState().directories.includes(directory)) workspace.createDirectory(directory);
  }
}
