"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { projectError } from "@/lib/api/browser-security.ts";
import { listProjects } from "@/services/projects/api.ts";

import type { Project, ProjectCollection, ProjectListState, Workspace } from "@nuriteo/api-client";

export function useProjectList(initialCollection: ProjectCollection, state: ProjectListState, workspace: Workspace) {
  const messages = useMessages();
  const [projects, setProjects] = useState<readonly Project[]>(initialCollection.items);
  const [cursor, setCursor] = useState(initialCollection.nextCursor);
  const [projectQuery, setProjectQuery] = useState("");
  const deferredProjectQuery = useDeferredValue(projectQuery);
  const [error, setError] = useState<string>();
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const paginationAbort = useRef<AbortController | undefined>(undefined);
  const normalizedQuery = deferredProjectQuery.trim().toLocaleLowerCase("ko-KR");
  const visibleProjects = useMemo(
    () =>
      normalizedQuery === ""
        ? projects
        : projects.filter((item) => `${item.name} ${item.slug}`.toLocaleLowerCase("ko-KR").includes(normalizedQuery)),
    [normalizedQuery, projects]
  );

  useEffect(() => () => paginationAbort.current?.abort(), []);
  useEffect(() => {
    setProjects(initialCollection.items);
    setCursor(initialCollection.nextCursor);
  }, [initialCollection]);

  async function loadMore() {
    if (cursor === null || isLoadingMore) return;
    paginationAbort.current?.abort();
    const controller = new AbortController();
    paginationAbort.current = controller;
    setIsLoadingMore(true);
    setError(undefined);
    try {
      const owner = { ownerType: workspace.ownerType, ownerId: workspace.ownerId };
      const result = await listProjects(
        createBrowserApiClient(),
        { owner, state, pageSize: 50, cursor },
        { signal: controller.signal }
      );
      setProjects((items) => [...items, ...result.data.items]);
      setCursor(result.data.nextCursor);
    } catch (cause) {
      setError(projectError(cause, "project-profile", messages).message);
    } finally {
      if (paginationAbort.current === controller) paginationAbort.current = undefined;
      setIsLoadingMore(false);
    }
  }

  return {
    error,
    hasMore: cursor !== null,
    isLoadingMore,
    isSearchPending: projectQuery !== deferredProjectQuery,
    loadMore,
    projectCount: projects.length,
    projectQuery,
    setProjectQuery,
    visibleProjects
  };
}
