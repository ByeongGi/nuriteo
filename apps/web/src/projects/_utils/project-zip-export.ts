import { writeZipArchive } from "#src/bundles/zip-archive.ts";
import type { RuntimeBundleFile } from "#src/runtime/runtime-adapter.ts";

/** Never in a download: installed packages and version control data. */
export const ALWAYS_EXCLUDED_DIRECTORIES: readonly string[] = Object.freeze([".git", "node_modules", ".pnpm-store"]);

/** Left out by default: output a build or dev server makes again from the source. */
export const BUILD_OUTPUT_DIRECTORIES: readonly string[] = Object.freeze([
  ".cache",
  ".next",
  ".nuxt",
  ".output",
  ".parcel-cache",
  ".svelte-kit",
  ".turbo",
  ".vercel",
  ".vite",
  "build",
  "coverage",
  "dist",
  "out"
]);

export interface ProjectZipOptions {
  readonly excludeBuildOutputs: boolean;
  /** The folder every file sits in inside the zip, usually the Project slug. */
  readonly rootFolder: string;
  readonly modifiedAt?: Date;
}

export interface ProjectZip {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly fileCount: number;
  readonly excludedCount: number;
}

/** Whether a Project path stays out of a download; only folder names count, not file names. */
export function isExcludedFromDownload(path: string, options: Pick<ProjectZipOptions, "excludeBuildOutputs">): boolean {
  const directories = path.split("/").slice(0, -1);
  return directories.some(
    (segment) =>
      ALWAYS_EXCLUDED_DIRECTORIES.includes(segment) ||
      (options.excludeBuildOutputs && BUILD_OUTPUT_DIRECTORIES.includes(segment))
  );
}

export async function createProjectZip(
  files: readonly Pick<RuntimeBundleFile, "path" | "bytes">[],
  options: ProjectZipOptions
): Promise<ProjectZip> {
  const included = files.filter((file) => !isExcludedFromDownload(file.path, options));
  const root = safeRootFolder(options.rootFolder);
  const bytes = await writeZipArchive(
    included.map((file) => ({ path: `${root}/${file.path}`, bytes: file.bytes })),
    options.modifiedAt
  );
  return { bytes, fileCount: included.length, excludedCount: files.length - included.length };
}

export function projectZipFileName(rootFolder: string, source: "draft" | "saved", savedVersion?: number): string {
  const root = safeRootFolder(rootFolder);
  if (source === "draft") return `${root}-draft.zip`;
  return savedVersion === undefined ? `${root}.zip` : `${root}-v${savedVersion}.zip`;
}

function safeRootFolder(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/gu, "-")
    .replace(/^\.+/u, "");
  return cleaned || "project";
}
