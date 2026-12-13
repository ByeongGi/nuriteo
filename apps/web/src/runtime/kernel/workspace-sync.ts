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

/** Directories that stay in the kernel only: installed packages and version control. */
const KERNEL_ONLY = new Set(["node_modules", ".git"]);

export function isKernelOnlyName(name: string): boolean {
  return KERNEL_ONLY.has(name);
}

export function isSyncedPath(path: string): boolean {
  return path !== "" && !path.split("/").some((segment) => KERNEL_ONLY.has(segment));
}

export function reconcile(baseline: Digests, workspace: Digests, kernel: Digests): SyncAction[] {
  const actions: SyncAction[] = [];
  for (const path of [...new Set([...workspace.keys(), ...kernel.keys()])].sort()) {
    const inWorkspace = workspace.get(path);
    const inKernel = kernel.get(path);
    const base = baseline.get(path);
    if (inWorkspace === inKernel) continue;
    if (inKernel === base) actions.push({ kind: inWorkspace === undefined ? "delete-in-kernel" : "to-kernel", path, conflict: false });
    else if (inWorkspace === base) actions.push({ kind: inKernel === undefined ? "delete-in-workspace" : "to-workspace", path, conflict: false });
    else actions.push({ kind: inKernel === undefined ? "to-kernel" : "to-workspace", path, conflict: true });
  }
  return actions;
}

export async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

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
  return new TextEncoder().encode(`${JSON.stringify({ version: 1, files: Object.fromEntries([...baseline].sort(([left], [right]) => (left < right ? -1 : 1))) })}\n`);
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
