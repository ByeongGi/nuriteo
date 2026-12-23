const HIDDEN_INSTALL_DIRECTORIES = new Set(["node_modules", ".pnpm-store"]);

export function isInstalledDependencyPath(path: string): boolean {
  return path.split("/").some((segment) => HIDDEN_INSTALL_DIRECTORIES.has(segment));
}

export function visibleStudioExplorerFiles<T extends { readonly path: string }>(files: readonly T[]): T[] {
  return files.filter((file) => !isInstalledDependencyPath(file.path));
}

const INITIAL_FILE_CANDIDATES = [
  "src/App.tsx",
  "src/App.jsx",
  "src/app.tsx",
  "src/App.vue",
  "src/App.svelte",
  "app/page.tsx",
  "src/app/page.tsx",
  "pages/index.tsx",
  "src/main.tsx",
  "src/index.tsx",
  "src/main.ts",
  "src/index.ts",
  "src/app.js",
  "src/index.js"
];

export function initialStudioFile<T extends { readonly kind: string; readonly path: string }>(
  files: readonly T[],
  requestedPath: string | null
): T | undefined {
  const textFiles = files.filter((file) => file.kind === "text");
  for (const path of [requestedPath, ...INITIAL_FILE_CANDIDATES]) {
    const match = textFiles.find((file) => file.path === path);
    if (match) return match;
  }
  return textFiles[0];
}

/** The files `?file=a,b` asks for that exist as text, or the usual first file when none does. */
export function initialStudioFiles<T extends { readonly kind: string; readonly path: string }>(
  files: readonly T[],
  requestedPaths: readonly string[]
): readonly string[] {
  const requested = requestedPaths.filter((path) => files.some((file) => file.kind === "text" && file.path === path));
  if (requested.length > 0) return requested;
  const fallback = initialStudioFile(files, null);
  return fallback === undefined ? [] : [fallback.path];
}
