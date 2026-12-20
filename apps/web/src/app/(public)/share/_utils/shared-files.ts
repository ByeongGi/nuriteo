import type { RuntimeBundleFile, RuntimeWorkspaceFile } from "#src/runtime/runtime-adapter.ts";

const PREFERRED_ENTRY_FILES = ["README.md", "readme.md", "package.json", "index.html"] as const;
const decoder = new TextDecoder("utf-8");

export function workspaceFileList(files: readonly RuntimeBundleFile[]): RuntimeWorkspaceFile[] {
  return files.map((file) => ({
    kind: file.kind,
    name: file.path.split("/").at(-1) ?? file.path,
    path: file.path,
    sizeBytes: file.bytes.byteLength
  }));
}

/** Opens a familiar entry file first, otherwise the first text file in tree order. */
export function initialSharedPath(files: readonly RuntimeBundleFile[]): string | undefined {
  for (const candidate of PREFERRED_ENTRY_FILES) {
    if (files.some((file) => file.path === candidate && file.kind === "text")) return candidate;
  }
  return files.find((file) => file.kind === "text")?.path;
}

export type SharedFileView =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "binary"; readonly sizeBytes: number }
  | { readonly kind: "missing" };

export function sharedFileView(files: readonly RuntimeBundleFile[], path: string | undefined): SharedFileView {
  const file = path === undefined ? undefined : files.find((item) => item.path === path);
  if (file === undefined) return { kind: "missing" };
  if (file.kind === "binary") return { kind: "binary", sizeBytes: file.bytes.byteLength };
  return { kind: "text", text: decoder.decode(file.bytes) };
}
