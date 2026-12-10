/**
 * A dedicated worker that owns one project's store: it holds the project's Web Lock for its
 * life, keeps the slot files open, and serves requests one at a time.
 */
import { opfsSlotDirectory } from "./opfs-directory.ts";
import { SPARE_SLOTS, SlotDevice } from "./slot-device.ts";
import { StorageStore } from "./storage-module.ts";
import { unpackTree } from "./storage-worker-protocol.ts";
import type { OpenCommand, OpenResult, StorageCall, StorageReplies, StorageReply, StorageRequest } from "./storage-worker-protocol.ts";

type Serving = { readonly store: StorageStore; readonly device: SlotDevice; readonly release: () => void; readonly packCap: number };

let state: { readonly kind: "idle" } | { readonly kind: "opening" } | ({ readonly kind: "serving" } & Serving) | { readonly kind: "closed" } = { kind: "idle" };
let queue = Promise.resolve();

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function post(message: OpenResult | StorageReply, transfer: Transferable[] = []): void {
  postMessage(message, { transfer });
}

async function open(command: OpenCommand): Promise<OpenResult> {
  const started = performance.now();
  return new Promise<OpenResult>((resolve) => {
    navigator.locks
      .request(`vk-storage:${command.project}`, { ifAvailable: true }, async (lock) => {
        if (lock === null) {
          resolve({ kind: "held-elsewhere" });
          return;
        }
        const locked = performance.now();
        const device = await SlotDevice.open(await opfsSlotDirectory(command.project));
        const opened = performance.now();
        try {
          const store = await StorageStore.instantiate(command.wasm, device);
          const instantiated = performance.now();
          const memoryBeforeOpen = store.memoryBytes;
          const heapBeforeOpen = store.heapBytes;
          store.open(command.packCap ?? 0);
          const heapAfterOpen = store.heapBytes;
          const done = performance.now();
          await device.refill();
          let release = () => {};
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          state = { kind: "serving", store, device, release, packCap: command.packCap ?? 0 };
          resolve({
            kind: "opened",
            timings: { lockMs: locked - started, deviceMs: opened - locked, instantiateMs: instantiated - opened, storeOpenMs: done - instantiated },
            memoryBeforeOpen,
            memoryAfterOpen: store.memoryBytes,
            heapBeforeOpen,
            heapAfterOpen,
            slots: device.slots
          });
          await held;
        } catch (error) {
          device.close();
          throw error;
        }
      })
      .catch((error: unknown) => resolve({ kind: "failed", message: describe(error) }));
  });
}

async function serve(serving: Serving, request: StorageRequest): Promise<StorageReplies[StorageRequest["op"]]> {
  const { store, device } = serving;
  switch (request.op) {
    case "put":
      store.put(request.path, request.kind, request.data);
      return null;
    case "putTree": {
      let files = 0;
      let bytes = 0;
      let commits = 0;
      for (const entry of unpackTree(request.tree)) {
        store.put(entry.path, entry.kind, entry.data);
        files += 1;
        bytes += entry.data.length;
        if (request.tick === true && store.tick(performance.now())) commits += 1;
        if (device.spare < SPARE_SLOTS / 2) await device.refill();
      }
      return { files, bytes, commits };
    }
    case "get":
      return store.get(request.path);
    case "getMany": {
      let bytes = 0;
      for (const path of request.paths) bytes += store.get(path).length;
      return { files: request.paths.length, bytes };
    }
    case "remove":
      store.remove(request.path);
      return null;
    case "rename":
      store.rename(request.from, request.to);
      return null;
    case "commit":
      store.commit();
      return null;
    case "checkpoint":
      store.checkpoint();
      return null;
    case "compact":
      return store.compact();
    case "tick":
      return store.tick(request.nowMs);
    case "stats":
      return { ...store.stats(), memoryBytes: store.memoryBytes, slots: device.slots };
    case "manifest":
      return store.manifest();
    case "reopen":
      store.close();
      store.open(serving.packCap);
      return null;
    case "close":
      store.close();
      device.close();
      state = { kind: "closed" };
      serving.release();
      return null;
    default: {
      const exhaustive: never = request;
      throw new Error(`unhandled storage request ${JSON.stringify(exhaustive)}`);
    }
  }
}

async function handle(data: OpenCommand | StorageCall): Promise<void> {
  if ("kind" in data) {
    if (state.kind !== "idle") {
      post({ kind: "failed", message: `storage worker got open while ${state.kind}` });
      return;
    }
    state = { kind: "opening" };
    const result = await open(data);
    if (result.kind !== "opened") state = { kind: "closed" };
    post(result);
    return;
  }
  const { id, request } = data;
  const started = performance.now();
  try {
    if (state.kind !== "serving") throw new Error(`storage worker is ${state.kind}`);
    const serving = state;
    const value = await serve(serving, request);
    const ms = performance.now() - started;
    post({ kind: "reply", id, ok: true, value, ms }, value instanceof Uint8Array ? [value.buffer as ArrayBuffer] : []);
    if (state.kind === "serving") await serving.device.refill();
  } catch (error) {
    post({ kind: "reply", id, ok: false, message: describe(error) });
  }
}

addEventListener("message", (event: MessageEvent<OpenCommand | StorageCall>) => {
  queue = queue.then(() => handle(event.data));
});
