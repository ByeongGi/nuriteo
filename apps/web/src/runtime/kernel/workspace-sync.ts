/**
 * Keeps the Studio workspace (what the editor shows and the server saves) and the kernel's
 * persistent /workspace (what terminal processes read and write) holding the same project files.
 *
 * The two never share an object. Each side changes on its own; this module is the one writer
 * between them, and it compares both against `agreed`, the content it last made equal on both
 * sides, so writes it makes itself come back as no-ops and nothing loops.
 *
 * On open the workspace holds what the server last saved, and the kernel holds what the person
 * left there, possibly unsaved. A three-way merge against `baseline` (the server content the
 * kernel was last opened or saved with) decides each path; a path both sides changed keeps the
 * kernel's content and is reported as a conflict.
 */
export type Digests = ReadonlyMap<string, string>;

export type SyncAction = {
  readonly kind: "to-kernel" | "to-workspace" | "delete-in-kernel" | "delete-in-workspace";
  readonly path: string;
  /** Both sides changed this path since the baseline; the kernel's side was kept. */
  readonly conflict: boolean;
};

/** Directories that stay in the kernel only: installed packages, version control and Next's build output. */
const KERNEL_ONLY = new Set(["node_modules", ".git", ".next"]);

export function isKernelOnlyName(name: string): boolean {
  return KERNEL_ONLY.has(name);
}

/** The kernel-only directory `path` lies in, such as `.next` for `.next/server/app.js`, or null. */
function kernelOnlyRoot(path: string): string | null {
  const segments = path.split("/");
  const index = segments.findIndex((segment) => KERNEL_ONLY.has(segment));
  return index === -1 ? null : segments.slice(0, index + 1).join("/");
}

export function isSyncedPath(path: string): boolean {
  return path !== "" && kernelOnlyRoot(path) === null;
}

/**
 * The workspace may still hold kernel-only paths an earlier sync copied there, such as `.next` before it
 * was kernel-only. They no longer follow the kernel, so each such directory is removed from the workspace.
 */
export function reconcile(baseline: Digests, workspace: Digests, kernel: Digests): SyncAction[] {
  const actions: SyncAction[] = [];
  const removed = new Set<string>();
  for (const path of [...new Set([...workspace.keys(), ...kernel.keys()])].sort()) {
    const root = kernelOnlyRoot(path);
    if (root !== null) {
      if (workspace.has(path) && !removed.has(root)) {
        removed.add(root);
        actions.push({ kind: "delete-in-workspace", path: root, conflict: false });
      }
      continue;
    }
    const inWorkspace = workspace.get(path);
    const inKernel = kernel.get(path);
    const base = baseline.get(path);
    if (inWorkspace === inKernel) continue;
    if (inKernel === base)
      actions.push({ kind: inWorkspace === undefined ? "delete-in-kernel" : "to-kernel", path, conflict: false });
    else if (inWorkspace === base)
      actions.push({ kind: inKernel === undefined ? "delete-in-workspace" : "to-workspace", path, conflict: false });
    else actions.push({ kind: inKernel === undefined ? "to-kernel" : "to-workspace", path, conflict: true });
  }
  return actions;
}

export async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Keeps a byte order mark as U+FEFF, so the file is written back with it. */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The text the workspace can hold for these bytes, or null for binary content. */
export function asText(bytes: Uint8Array): string | null {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

/** The persisted baseline: the server content the kernel last agreed with. */
export function encodeBaseline(baseline: Digests): Uint8Array {
  return new TextEncoder().encode(
    `${JSON.stringify({ version: 1, files: Object.fromEntries([...baseline].sort(([left], [right]) => (left < right ? -1 : 1))) })}\n`
  );
}

export function decodeBaseline(bytes: Uint8Array | null): Map<string, string> {
  if (bytes === null) return new Map();
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed !== "object" || parsed === null || Reflect.get(parsed, "version") !== 1) return new Map();
    const files: unknown = Reflect.get(parsed, "files");
    if (typeof files !== "object" || files === null) return new Map();
    return new Map(Object.entries(files).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return new Map();
  }
}

/** The workspace revision whose content the kernel already has, or is queued to get. */
export class SeenRevision {
  #seen = -1;

  reset(): void {
    this.#seen = -1;
  }

  /** Marks `revision` seen; false when it already was, so there is nothing to push. */
  take(revision: number): boolean {
    if (revision === this.#seen) return false;
    this.#seen = revision;
    return true;
  }

  /**
   * Runs one synchronous workspace write that copies kernel content. The revision it makes counts as
   * seen, unless an edit is already waiting for a push: then the revision stays unseen and the next
   * poll pushes that edit.
   */
  own<T>(revision: () => number, write: () => T): T {
    const waiting = revision() !== this.#seen;
    const result = write();
    if (!waiting) this.#seen = revision();
    return result;
  }
}
