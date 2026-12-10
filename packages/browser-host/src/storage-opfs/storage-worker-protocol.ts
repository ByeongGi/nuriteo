import type { EntryKind, StoreStats } from "./storage-module.ts";

export type OpenCommand = {
  readonly kind: "open";
  readonly project: string;
  readonly wasm: WebAssembly.Module;
  /** Bytes per pack; 0 keeps the store's default. */
  readonly packCap?: number;
};

/** Milliseconds spent in each opening step, measured inside the worker. */
export type OpenTimings = { readonly lockMs: number; readonly deviceMs: number; readonly instantiateMs: number; readonly storeOpenMs: number };

export type OpenResult =
  | { readonly kind: "opened"; readonly timings: OpenTimings; readonly memoryBeforeOpen: number; readonly memoryAfterOpen: number; readonly heapBeforeOpen: number; readonly heapAfterOpen: number; readonly slots: number }
  | { readonly kind: "held-elsewhere" }
  | { readonly kind: "failed"; readonly message: string };

export type StorageRequest =
  | { readonly op: "put"; readonly path: string; readonly kind: EntryKind; readonly data?: Uint8Array }
  /** Puts every entry of a `packTree` buffer; with `tick`, runs the commit policy on the wall clock between files. */
  | { readonly op: "putTree"; readonly tree: ArrayBuffer; readonly tick?: boolean }
  | { readonly op: "get"; readonly path: string }
  | { readonly op: "getMany"; readonly paths: readonly string[] }
  | { readonly op: "remove"; readonly path: string }
  | { readonly op: "rename"; readonly from: string; readonly to: string }
  | { readonly op: "commit" }
  | { readonly op: "checkpoint" }
  | { readonly op: "compact" }
  | { readonly op: "tick"; readonly nowMs: number }
  | { readonly op: "stats" }
  | { readonly op: "manifest" }
  /** Drops the store without committing and opens it again over the same device, as a reload would. */
  | { readonly op: "reopen" }
  /** Drops the store without committing, closes the slot files, and releases the lock. */
  | { readonly op: "close" };

export type StorageOp = StorageRequest["op"];

export type StorageReplies = {
  readonly put: null;
  readonly putTree: { readonly files: number; readonly bytes: number; readonly commits: number };
  readonly get: Uint8Array;
  readonly getMany: { readonly files: number; readonly bytes: number };
  readonly remove: null;
  readonly rename: null;
  readonly commit: null;
  readonly checkpoint: null;
  readonly compact: number;
  readonly tick: boolean;
  readonly stats: StoreStats & { readonly memoryBytes: number; readonly slots: number };
  readonly manifest: string;
  readonly reopen: null;
  readonly close: null;
};

export type StorageCall = { readonly id: number; readonly request: StorageRequest };

/** `ms` is the time the worker spent on the request, excluding messaging. */
export type StorageReply =
  | { readonly kind: "reply"; readonly id: number; readonly ok: true; readonly value: StorageReplies[StorageOp]; readonly ms: number }
  | { readonly kind: "reply"; readonly id: number; readonly ok: false; readonly message: string };

const KINDS: readonly EntryKind[] = ["file", "dir", "symlink"];

export type TreeEntry = { readonly path: string; readonly kind: EntryKind; readonly data: Uint8Array };

/** Packs entries as `kind u8, path length u32, data length u32, path, data`, little endian. */
export function packTree(entries: readonly TreeEntry[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const paths = entries.map((entry) => encoder.encode(entry.path));
  const size = entries.reduce((sum, entry, i) => sum + 9 + (paths[i]?.length ?? 0) + entry.data.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let at = 0;
  entries.forEach((entry, i) => {
    const path = paths[i] ?? new Uint8Array(0);
    view.setUint8(at, KINDS.indexOf(entry.kind));
    view.setUint32(at + 1, path.length, true);
    view.setUint32(at + 5, entry.data.length, true);
    out.set(path, at + 9);
    out.set(entry.data, at + 9 + path.length);
    at += 9 + path.length + entry.data.length;
  });
  return out;
}

export function* unpackTree(tree: ArrayBuffer): Generator<TreeEntry> {
  const bytes = new Uint8Array(tree);
  const view = new DataView(tree);
  const decoder = new TextDecoder();
  for (let at = 0; at < bytes.length; ) {
    const kind = KINDS[view.getUint8(at)];
    if (kind === undefined) throw new Error(`packed tree has an unknown entry kind at byte ${at}`);
    const pathLen = view.getUint32(at + 1, true);
    const dataLen = view.getUint32(at + 5, true);
    const path = decoder.decode(bytes.subarray(at + 9, at + 9 + pathLen));
    yield { path, kind, data: bytes.subarray(at + 9 + pathLen, at + 9 + pathLen + dataLen) };
    at += 9 + pathLen + dataLen;
  }
}
