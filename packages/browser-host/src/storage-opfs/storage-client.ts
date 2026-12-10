import type { OpenCommand, OpenResult, StorageCall, StorageOp, StorageReplies, StorageReply, StorageRequest } from "./storage-worker-protocol.ts";

export const STORAGE_WORKER_URL = new URL("./storage-worker.ts", import.meta.url);

export type Timed<T> = { readonly value: T; readonly ms: number };

/** Talks to one `storage-worker.ts`; requests run in the order sent. */
export class StorageClient {
  readonly worker: Worker;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (reply: StorageReply) => void }>();

  private constructor(worker: Worker) {
    this.worker = worker;
    worker.addEventListener("message", (event: MessageEvent<StorageReply>) => {
      const waiter = this.pending.get(event.data.id);
      this.pending.delete(event.data.id);
      waiter?.resolve(event.data);
    });
  }

  /** Starts a worker for `project`; a project another worker holds yields `held-elsewhere`. */
  static async open(
    options: Omit<OpenCommand, "kind">,
    worker = new Worker(STORAGE_WORKER_URL, { type: "module" })
  ): Promise<{ readonly result: OpenResult; readonly client: StorageClient | undefined }> {
    const result = await new Promise<OpenResult>((resolve, reject) => {
      const onMessage = (event: MessageEvent<OpenResult>) => {
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        resolve(event.data);
      };
      const onError = (event: ErrorEvent) => reject(new Error(`storage worker failed to start: ${event.message}`));
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onError);
      worker.postMessage({ kind: "open", ...options } satisfies OpenCommand);
    });
    if (result.kind !== "opened") {
      worker.terminate();
      return { result, client: undefined };
    }
    return { result, client: new StorageClient(worker) };
  }

  async timed<K extends StorageOp>(request: Extract<StorageRequest, { op: K }>, transfer: Transferable[] = []): Promise<Timed<StorageReplies[K]>> {
    const id = this.nextId++;
    const reply = await new Promise<StorageReply>((resolve) => {
      this.pending.set(id, { resolve });
      this.worker.postMessage({ id, request } satisfies StorageCall, transfer);
    });
    if (!reply.ok) throw new Error(`storage ${request.op} failed: ${reply.message}`);
    return { value: reply.value as StorageReplies[K], ms: reply.ms };
  }

  async call<K extends StorageOp>(request: Extract<StorageRequest, { op: K }>, transfer: Transferable[] = []): Promise<StorageReplies[K]> {
    return (await this.timed(request, transfer)).value;
  }

  /** Closes the store without committing, releases the project, and ends the worker. */
  async close(): Promise<void> {
    await this.call({ op: "close" });
    this.worker.terminate();
  }
}
