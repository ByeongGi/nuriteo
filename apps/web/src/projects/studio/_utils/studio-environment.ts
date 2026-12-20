import type { Project, RuntimeEnvironmentVariable } from "@nuriteo/api-client";

import { createBrowserApiClient } from "#src/lib/api/browser-client.ts";
import { getRuntimeEnvironment } from "@/services/projects/api.ts";

/**
 * The project's environment variables, secrets opened, for the processes this Studio session
 * starts. They stay in memory: nothing here writes them into the workspace. Someone who cannot
 * write the project, or a server that cannot answer, gets none, and the Studio still starts.
 */
export async function loadStudioEnvironment(
  project: Pick<Project, "id" | "ownerId" | "ownerType">,
  signal: AbortSignal
): Promise<readonly RuntimeEnvironmentVariable[]> {
  try {
    const result = await getRuntimeEnvironment(
      createBrowserApiClient(),
      { owner: { ownerType: project.ownerType, ownerId: project.ownerId }, projectId: project.id },
      { signal }
    );
    return result.data.items;
  } catch {
    return [];
  }
}

/** The variables as one environment object, for the shipped runtime's processes. */
export function environmentRecord(variables: readonly RuntimeEnvironmentVariable[]): Record<string, string> {
  return Object.fromEntries(variables.map((variable) => [variable.name, variable.value]));
}
