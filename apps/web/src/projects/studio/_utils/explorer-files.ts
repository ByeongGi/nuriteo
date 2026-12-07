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
  "app/page.tsx",
  "src/app/page.tsx",
  "pages/index.tsx",
  "src/main.tsx",
  "src/index.tsx"
];

export function initialStudioFile<T extends { readonly kind: string; readonly path: string }>(files: readonly T[], requestedPath: string | null): T | undefined {
  const textFiles = files.filter((file) => file.kind === "text");
  for (const path of [requestedPath, ...INITIAL_FILE_CANDIDATES]) {
    const match = textFiles.find((file) => file.path === path);
    if (match) return match;
  }
  return textFiles[0];
}
