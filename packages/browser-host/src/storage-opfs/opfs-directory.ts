import type { SlotDirectory, SyncHandle } from "./slot-device.ts";

/** The OPFS calls used here; TypeScript's DOM lib omits the worker-only and async-iterable parts. */
type OpfsDirectoryHandle = {
  readonly getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<OpfsDirectoryHandle>;
  readonly getFileHandle: (name: string, options?: { create?: boolean }) => Promise<{ createSyncAccessHandle: () => Promise<SyncHandle> }>;
  readonly removeEntry: (name: string, options?: { recursive?: boolean }) => Promise<void>;
  readonly keys: () => AsyncIterable<string>;
};

export const OPFS_ROOT = "vk-storage";

async function storageRoot(): Promise<OpfsDirectoryHandle> {
  const root = (await navigator.storage.getDirectory()) as unknown as OpfsDirectoryHandle;
  return root.getDirectoryHandle(OPFS_ROOT, { create: true });
}

/** `vk-storage/<project>/` in the origin private file system. Sync handles need a dedicated worker. */
export async function opfsSlotDirectory(project: string): Promise<SlotDirectory> {
  const dir = await (await storageRoot()).getDirectoryHandle(project, { create: true });
  return {
    list: async () => {
      const names: string[] = [];
      for await (const name of dir.keys()) names.push(name);
      return names;
    },
    open: async (file) => (await dir.getFileHandle(file, { create: true })).createSyncAccessHandle()
  };
}

/** Deletes a project's files; fails while a worker holds them open. */
export async function removeOpfsProject(project: string): Promise<void> {
  try {
    await (await storageRoot()).removeEntry(project, { recursive: true });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
}
