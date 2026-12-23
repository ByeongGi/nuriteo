"use client";

import { useState } from "react";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { changeFailureMessage } from "@/projects/_utils/project-changes.ts";
import { compareProjectTrees, getProjectComparisonFile } from "@/services/git/api.ts";

import type { ProjectFileChange, ProjectFileDiff, ProjectTreeReference } from "@nuriteo/api-client";

export interface HistoryComparison {
  readonly from: ProjectTreeReference;
  readonly fromLabel: string;
  readonly to: ProjectTreeReference;
  readonly toLabel: string;
  readonly files: readonly ProjectFileChange[];
}

/** Compares two saved trees of a Project: versions, recovery checkpoints or the server Working Head. */
export function useProjectHistoryCompare(projectId: string) {
  const t = useMessages();
  const [comparison, setComparison] = useState<HistoryComparison>();
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState<string>();

  async function compare(
    from: { readonly reference: ProjectTreeReference; readonly label: string },
    to: { readonly reference: ProjectTreeReference; readonly label: string }
  ) {
    setComparing(true);
    setError(undefined);
    try {
      const result = await compareProjectTrees(createBrowserApiClient(), {
        projectId,
        from: from.reference,
        to: to.reference
      });
      setComparison({
        from: from.reference,
        fromLabel: from.label,
        to: to.reference,
        toLabel: to.label,
        files: result.data
      });
    } catch (cause) {
      setComparison(undefined);
      setError(changeFailureMessage(cause, t));
    } finally {
      setComparing(false);
    }
  }

  async function loadFile(path: string): Promise<ProjectFileDiff> {
    if (comparison === undefined) throw new Error("no comparison");
    const result = await getProjectComparisonFile(createBrowserApiClient(), {
      projectId,
      from: comparison.from,
      to: comparison.to,
      path
    });
    return result.data;
  }

  return { compare, comparing, comparison, error, loadFile };
}
