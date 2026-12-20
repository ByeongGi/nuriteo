import { listZipEntries, readZipEntry, ZipArchiveError } from "#src/bundles/zip-archive.ts";
import { MAX_RESUME_FILE_BYTES, MAX_RESUME_FILES, MAX_RESUME_LOGICAL_BYTES } from "#src/resume/project-content.ts";
import type { RuntimeBundleFile, RuntimeWorkspaceFile } from "#src/runtime/runtime-adapter.ts";
import type { ProjectTemplateId } from "@nuriteo/api-client";

/**
 * Limits for files brought in from the user's computer. They are the limits a
 * saved Project must meet for Studio to open it again (resume/project-content.ts),
 * which are also the Local Draft limits (runtime-workspace.ts); the server's
 * own Save admission limits are wider, so anything inside these saves too.
 */
export const PROJECT_IMPORT_LIMITS = Object.freeze({
  maxFiles: MAX_RESUME_FILES,
  maxFileBytes: MAX_RESUME_FILE_BYTES,
  maxTotalBytes: MAX_RESUME_LOGICAL_BYTES,
  /** A zip may hold more than it imports (node_modules, .git), so the archive itself gets more room. */
  maxArchiveBytes: 32 * 1024 * 1024,
  maxArchiveEntries: 20_000,
  maxPathBytes: 512,
  maxDepth: 32,
  maxSegmentBytes: 255
});

/** Folders never imported: they are rebuilt (node_modules) or are not Project content (.git). */
const SKIPPED_DIRECTORY_NAMES = new Set([".git", "node_modules", ".pnpm-store", "__MACOSX"]);
const SKIPPED_FILE_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export type ProjectImportErrorCode =
  | "ARCHIVE_INVALID"
  | "ARCHIVE_TOO_LARGE"
  | "ARCHIVE_ENCRYPTED"
  | "ARCHIVE_UNSUPPORTED"
  | "UNSAFE_PATH"
  | "SYMLINK"
  | "DUPLICATE_PATH"
  | "FILE_TOO_LARGE"
  | "TOO_MANY_FILES"
  | "TOTAL_TOO_LARGE"
  | "EMPTY";

/** An import failure whose message is ready to show to the user. */
export class ProjectImportError extends Error {
  readonly code: ProjectImportErrorCode;

  constructor(code: ProjectImportErrorCode, message: string) {
    super(message);
    this.name = "ProjectImportError";
    this.code = code;
  }
}

export interface ProjectImportResult {
  /** Sanitized, UTF-8 byte-ordered files, ready for a Save or the Local Draft. */
  readonly files: readonly RuntimeBundleFile[];
  /** Entries left out on purpose: node_modules, .git, OS metadata. */
  readonly skippedCount: number;
  /** The single top-level folder that wrapped everything, now removed. */
  readonly strippedFolder: string | undefined;
}

/** One file picked or dropped from the user's computer, with its path relative to the drop. */
export interface ProjectUploadCandidate {
  readonly path: string;
  readonly size: number;
  read(): Promise<Uint8Array>;
}

export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

/**
 * Turns a path from a zip entry or a dropped folder into a Project path.
 * Returns `null` for entries that are skipped on purpose and throws for
 * unsafe ones: absolute paths, drive letters, `..`, empty segments.
 */
export function sanitizeImportPath(raw: string): string | null {
  const unified = raw.replaceAll("\\", "/");
  if (unified.startsWith("/") || /^[A-Za-z]:/u.test(unified) || /[\u0000-\u001f\u007f]/u.test(unified)) throw unsafePath(raw);
  const segments = unified.normalize("NFC").split("/");
  while (segments[0] === ".") segments.shift();
  if (segments.at(-1) === "") segments.pop();
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) throw unsafePath(raw);
  if (segments.slice(0, -1).some((segment) => SKIPPED_DIRECTORY_NAMES.has(segment))) return null;
  if (SKIPPED_DIRECTORY_NAMES.has(segments.at(-1) ?? "") || SKIPPED_FILE_NAMES.has(segments.at(-1) ?? "")) return null;
  const path = segments.join("/");
  const encoder = new TextEncoder();
  if (
    segments.length > PROJECT_IMPORT_LIMITS.maxDepth
    || encoder.encode(path).byteLength > PROJECT_IMPORT_LIMITS.maxPathBytes
    || segments.some((segment) => encoder.encode(segment).byteLength > PROJECT_IMPORT_LIMITS.maxSegmentBytes)
  ) throw new ProjectImportError("UNSAFE_PATH", `경로가 너무 길거나 깊습니다: ${raw}`);
  return path;
}

/** When every path sits inside one folder, as GitHub and Finder zips do, returns that folder's name. */
export function sharedTopFolder(paths: readonly string[]): string | undefined {
  const [first] = paths;
  if (first === undefined || !first.includes("/")) return undefined;
  const folder = first.slice(0, first.indexOf("/"));
  return paths.every((path) => path.startsWith(`${folder}/`)) ? folder : undefined;
}

/** Text is whatever decodes as strict UTF-8, the same rule the workspace runtime uses on export. */
export function classifyImportedBytes(bytes: Uint8Array): RuntimeBundleFile["kind"] {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "text";
  } catch {
    return "binary";
  }
}

/** Reads a zip into Project files, checking paths and limits before inflating any entry. */
export async function readProjectZip(archive: Uint8Array): Promise<ProjectImportResult> {
  if (archive.byteLength > PROJECT_IMPORT_LIMITS.maxArchiveBytes) {
    throw new ProjectImportError("ARCHIVE_TOO_LARGE", `zip 파일이 너무 큽니다. ${formatByteLimit(PROJECT_IMPORT_LIMITS.maxArchiveBytes)} 이하의 파일만 올릴 수 있습니다.`);
  }
  try {
    const entries = listZipEntries(archive, { maxEntries: PROJECT_IMPORT_LIMITS.maxArchiveEntries });
    let skippedCount = 0;
    const kept: { readonly path: string; readonly entry: (typeof entries)[number] }[] = [];
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      const path = sanitizeImportPath(entry.name);
      if (path === null) {
        skippedCount += 1;
        continue;
      }
      if (entry.isSymlink) throw new ProjectImportError("SYMLINK", `심볼릭 링크는 가져올 수 없습니다: ${entry.name}`);
      kept.push({ path, entry });
    }
    const strippedFolder = sharedTopFolder(kept.map((item) => item.path));
    const planned = kept.map((item) => ({
      ...item,
      path: strippedFolder === undefined ? item.path : item.path.slice(strippedFolder.length + 1)
    }));
    assertWithinLimits(planned.map((item) => ({ path: item.path, size: item.entry.uncompressedBytes })), 0, 0);
    const files: RuntimeBundleFile[] = [];
    for (const item of planned) {
      const bytes = await readZipEntry(archive, item.entry);
      files.push({ path: item.path, kind: classifyImportedBytes(bytes), bytes });
    }
    return { files: sortByUtf8Path(files), skippedCount, strippedFolder };
  } catch (error) {
    throw translateZipError(error);
  }
}

/** Reads picked or dropped files into Project files under `targetDirectory`. */
export async function readUploadCandidates(
  candidates: readonly ProjectUploadCandidate[],
  targetDirectory: string
): Promise<ProjectImportResult> {
  let skippedCount = 0;
  const planned: { readonly path: string; readonly candidate: ProjectUploadCandidate }[] = [];
  for (const candidate of candidates) {
    const relative = sanitizeImportPath(candidate.path);
    if (relative === null) {
      skippedCount += 1;
      continue;
    }
    const path = sanitizeImportPath(targetDirectory ? `${targetDirectory}/${relative}` : relative);
    if (path === null) {
      skippedCount += 1;
      continue;
    }
    planned.push({ path, candidate });
  }
  assertWithinLimits(planned.map((item) => ({ path: item.path, size: item.candidate.size })), 0, 0, { checkCount: false, checkTotal: false });
  const files: RuntimeBundleFile[] = [];
  for (const item of planned) {
    const bytes = await item.candidate.read();
    if (bytes.byteLength > PROJECT_IMPORT_LIMITS.maxFileBytes) throw fileTooLarge(item.path);
    files.push({ path: item.path, kind: classifyImportedBytes(bytes), bytes });
  }
  return { files: sortByUtf8Path(files), skippedCount, strippedFolder: undefined };
}

/**
 * Picks the runtime template for an imported Project: Next.js when the root
 * package.json depends on `next`, otherwise Vite + React.
 */
export function inferProjectTemplate(files: readonly RuntimeBundleFile[]): ProjectTemplateId {
  const manifest = files.find((file) => file.path === "package.json" && file.kind === "text");
  if (manifest === undefined) return "vite-react";
  try {
    const parsed = JSON.parse(new TextDecoder().decode(manifest.bytes)) as { dependencies?: unknown; devDependencies?: unknown };
    const declares = (field: unknown) => typeof field === "object" && field !== null && Object.hasOwn(field, "next");
    return declares(parsed.dependencies) || declares(parsed.devDependencies) ? "next-app" : "vite-react";
  } catch {
    return "vite-react";
  }
}

export interface ProjectUploadPlan {
  readonly conflicts: readonly string[];
  readonly additions: readonly string[];
}

/**
 * Checks uploaded files against the Local Draft: which paths already exist,
 * which clash with a folder or file of the same name, and whether the result
 * stays within the limits when every conflict is overwritten.
 */
export function planProjectUpload(
  existing: readonly Pick<RuntimeWorkspaceFile, "path" | "sizeBytes">[],
  files: readonly RuntimeBundleFile[]
): ProjectUploadPlan {
  const existingSizes = new Map(existing.map((file) => [file.path, file.sizeBytes]));
  const conflicts: string[] = [];
  const additions: string[] = [];
  let replacedBytes = 0;
  for (const file of files) {
    const clash = existing.find((candidate) => candidate.path.startsWith(`${file.path}/`) || file.path.startsWith(`${candidate.path}/`));
    if (clash !== undefined) throw new ProjectImportError("DUPLICATE_PATH", `같은 이름의 파일과 폴더가 겹칩니다: ${file.path}`);
    const size = existingSizes.get(file.path);
    if (size === undefined) additions.push(file.path);
    else {
      conflicts.push(file.path);
      replacedBytes += size;
    }
  }
  const currentBytes = existing.reduce((total, file) => total + file.sizeBytes, 0);
  assertWithinLimits(
    files.map((file) => ({ path: file.path, size: file.bytes.byteLength })),
    existing.length - conflicts.length,
    currentBytes - replacedBytes
  );
  return { conflicts, additions };
}

function assertWithinLimits(
  files: readonly { readonly path: string; readonly size: number }[],
  existingCount: number,
  existingBytes: number,
  checks: { readonly checkCount?: boolean; readonly checkTotal?: boolean } = {}
): void {
  if (files.length === 0) throw new ProjectImportError("EMPTY", "가져올 파일이 없습니다. node_modules와 .git 폴더는 가져오지 않습니다.");
  const seen = new Set<string>();
  let total = existingBytes;
  for (const file of files) {
    if (seen.has(file.path)) throw new ProjectImportError("DUPLICATE_PATH", `같은 경로의 파일이 두 번 들어 있습니다: ${file.path}`);
    seen.add(file.path);
    if (file.size > PROJECT_IMPORT_LIMITS.maxFileBytes) throw fileTooLarge(file.path);
    total += file.size;
  }
  const count = existingCount + files.length;
  if (checks.checkCount !== false && count > PROJECT_IMPORT_LIMITS.maxFiles) {
    throw new ProjectImportError("TOO_MANY_FILES", `파일이 너무 많습니다. 프로젝트에는 파일을 ${PROJECT_IMPORT_LIMITS.maxFiles}개까지 둘 수 있는데 ${count}개가 됩니다.`);
  }
  if (checks.checkTotal !== false && total > PROJECT_IMPORT_LIMITS.maxTotalBytes) {
    throw new ProjectImportError("TOTAL_TOO_LARGE", `파일 크기 합계가 너무 큽니다. 프로젝트 전체는 ${formatByteLimit(PROJECT_IMPORT_LIMITS.maxTotalBytes)}까지 둘 수 있습니다.`);
  }
}

function fileTooLarge(path: string): ProjectImportError {
  return new ProjectImportError("FILE_TOO_LARGE", `파일이 너무 큽니다: ${path}. 파일 하나는 ${formatByteLimit(PROJECT_IMPORT_LIMITS.maxFileBytes)}까지 올릴 수 있습니다.`);
}

function unsafePath(raw: string): ProjectImportError {
  return new ProjectImportError("UNSAFE_PATH", `안전하지 않은 경로는 가져올 수 없습니다: ${raw}`);
}

function translateZipError(error: unknown): unknown {
  if (!(error instanceof ZipArchiveError)) return error;
  switch (error.code) {
    case "ZIP_ENCRYPTED":
      return new ProjectImportError("ARCHIVE_ENCRYPTED", "암호가 걸린 zip 파일은 열 수 없습니다. 암호 없이 다시 압축하세요.");
    case "ZIP_UNSUPPORTED":
      return new ProjectImportError("ARCHIVE_UNSUPPORTED", "지원하지 않는 zip 형식입니다. 일반 zip 형식(4GB 미만, 기본 압축)으로 다시 압축하세요.");
    case "ZIP_TOO_MANY_ENTRIES":
      return new ProjectImportError("TOO_MANY_FILES", `zip 파일에 항목이 너무 많습니다. ${PROJECT_IMPORT_LIMITS.maxArchiveEntries.toLocaleString("ko-KR")}개 이하로 줄여 주세요.`);
    default:
      return new ProjectImportError("ARCHIVE_INVALID", "zip 파일을 읽을 수 없습니다. 파일이 손상되지 않았는지 확인하세요.");
  }
}

function sortByUtf8Path(files: RuntimeBundleFile[]): RuntimeBundleFile[] {
  const encoder = new TextEncoder();
  const keyed = files.map((file) => ({ file, key: encoder.encode(file.path) }));
  keyed.sort((left, right) => {
    const length = Math.min(left.key.byteLength, right.key.byteLength);
    for (let index = 0; index < length; index += 1) {
      const difference = (left.key[index] ?? 0) - (right.key[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return left.key.byteLength - right.key.byteLength;
  });
  return keyed.map((item) => item.file);
}
