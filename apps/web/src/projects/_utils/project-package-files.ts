/**
 * Reads files a project's installed packages hold, which the Studio workspace leaves out: on the
 * virtual kernel they live in its node_modules. Registered per editor project key while a kernel
 * runs, so editor tooling can prefer the project's own tool versions.
 */

/** Each project-relative path's UTF-8 text, or null when it is not a readable text file. */
export type ReadPackageFiles = (paths: readonly string[]) => Promise<ReadonlyArray<string | null>>;

const readersByProject = new Map<string, ReadPackageFiles>();
const listeners = new Set<(projectKey: string) => void>();

export function setProjectPackageReader(projectKey: string, reader: ReadPackageFiles | undefined): void {
  if (reader === undefined) readersByProject.delete(projectKey);
  else readersByProject.set(projectKey, reader);
  for (const listener of listeners) listener(projectKey);
}

export function projectPackageReader(projectKey: string): ReadPackageFiles | undefined {
  return readersByProject.get(projectKey);
}

/** Calls `listener` with the project key whenever a project's reader comes or goes. */
export function onProjectPackageReaderChange(listener: (projectKey: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
