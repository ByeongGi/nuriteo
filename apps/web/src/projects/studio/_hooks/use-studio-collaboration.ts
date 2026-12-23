"use client";

import type { Project } from "@nuriteo/api-client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  StudioCollaboration,
  type CollaborationHost,
  type CollaborationSnapshot
} from "@/projects/studio/_utils/studio-collaboration-client.ts";
import { realtimeUrl } from "@/projects/studio/_utils/studio-collaboration-protocol.ts";

export interface StudioCollaborationView {
  readonly client: StudioCollaboration | undefined;
  readonly snapshot: CollaborationSnapshot | undefined;
}

interface Options {
  /** Connects while the workspace is open. */
  readonly enabled: boolean;
  readonly host: CollaborationHost;
  readonly openPaths: readonly string[];
  readonly project: Pick<Project, "id" | "ownerId" | "ownerType">;
  readonly selectedPath: string | undefined;
}

const NO_SNAPSHOT = () => undefined;
const NO_SUBSCRIPTION = () => () => undefined;

/** Joins the project's realtime room while the Studio's workspace is open. */
export function useStudioCollaboration({
  enabled,
  host,
  openPaths,
  project,
  selectedPath
}: Options): StudioCollaborationView {
  const hostRef = useRef(host);
  hostRef.current = host;
  const [client, setClient] = useState<StudioCollaboration>();
  const { id, ownerId, ownerType } = project;

  useEffect(() => {
    if (!enabled) return;
    const next = new StudioCollaboration({
      host: {
        applyRemoteText: (path, text) => hostRef.current.applyRemoteText(path, text),
        readText: (path) => hostRef.current.readText(path)
      },
      url: realtimeUrl(globalThis.location, { id, ownerId, ownerType })
    });
    setClient(next);
    return () => {
      next.dispose();
      setClient(undefined);
    };
  }, [enabled, id, ownerId, ownerType]);

  useEffect(() => {
    client?.setOpenPaths(openPaths);
  }, [client, openPaths]);

  useEffect(() => {
    client?.setFocus(selectedPath);
  }, [client, selectedPath]);

  const snapshot = useSyncExternalStore(
    client?.subscribe ?? NO_SUBSCRIPTION,
    client?.getSnapshot ?? NO_SNAPSHOT,
    NO_SNAPSHOT
  );
  return { client, snapshot };
}
