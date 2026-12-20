import { PROJECT_IMPORT_LIMITS, ProjectImportError } from "#src/projects/_utils/project-file-import.ts";
import type { ProjectUploadCandidate } from "#src/projects/_utils/project-file-import.ts";

/** Folders not walked at all when a folder is dropped: they are never uploaded and can be huge. */
const UNWALKED_DIRECTORIES = new Set([".git", "node_modules", ".pnpm-store"]);

/** Whether a drag carries files from the operating system rather than a path from the file tree. */
export function carriesOsFiles(dataTransfer: Pick<DataTransfer, "types">): boolean {
  return Array.from(dataTransfer.types).includes("Files");
}

/**
 * Reads the entries out of a drop while the event is still live, then walks
 * dropped folders. Browsers without `webkitGetAsEntry` get the flat file list.
 */
export function collectDroppedFiles(dataTransfer: DataTransfer): Promise<readonly ProjectUploadCandidate[]> {
  const items = Array.from(dataTransfer.items).filter((item) => item.kind === "file");
  const entries = items.map((item) => item.webkitGetAsEntry?.() ?? null);
  if (entries.length === 0 || entries.some((entry) => entry === null)) {
    return Promise.resolve(candidatesFromFiles(Array.from(dataTransfer.files)));
  }
  return walkEntries(entries.filter((entry): entry is FileSystemEntry => entry !== null));
}

/** Candidates from an `<input type="file">`, keeping folder structure when a folder was picked. */
export function candidatesFromFiles(files: readonly File[]): readonly ProjectUploadCandidate[] {
  return files.map((file) => candidate(file.webkitRelativePath || file.name, file));
}

async function walkEntries(roots: readonly FileSystemEntry[]): Promise<readonly ProjectUploadCandidate[]> {
  const candidates: ProjectUploadCandidate[] = [];
  const pending: { readonly entry: FileSystemEntry; readonly path: string }[] = roots.map((entry) => ({ entry, path: entry.name }));
  let visited = 0;
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    visited += 1;
    if (visited > PROJECT_IMPORT_LIMITS.maxArchiveEntries) {
      throw new ProjectImportError("TOO_MANY_FILES", "끌어다 놓은 폴더에 파일이 너무 많습니다. node_modules 같은 큰 폴더를 빼고 다시 올리세요.");
    }
    const { entry, path } = next;
    if (entry.isFile) {
      candidates.push(candidate(path, await readEntryFile(entry as FileSystemFileEntry)));
    } else if (entry.isDirectory && !UNWALKED_DIRECTORIES.has(entry.name)) {
      for (const child of await readDirectory(entry as FileSystemDirectoryEntry)) pending.push({ entry: child, path: `${path}/${child.name}` });
    }
  }
  return candidates;
}

function candidate(path: string, file: File): ProjectUploadCandidate {
  return {
    path,
    size: file.size,
    read: async () => new Uint8Array(await file.arrayBuffer())
  };
}

function readEntryFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

/** `readEntries` returns entries in batches; it is called until it returns none. */
async function readDirectory(entry: FileSystemDirectoryEntry): Promise<readonly FileSystemEntry[]> {
  const reader = entry.createReader();
  const children: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) return children;
    children.push(...batch);
  }
}
