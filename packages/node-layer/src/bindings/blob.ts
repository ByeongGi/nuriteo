// internalBinding('blob'), as src/node_blob.cc exposes it to lib/internal/blob.js: a Blob's bytes
// live in this worker's memory, one copy per handle, and a reader hands them over in one pull.
// Blobs backed by a file read the file when they are made, not when they are read.
import { readWholeFile } from "../kernel.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";

/** bob::Status as the reader's pull callback reports it. */
const STATUS = { eos: 0, continue: 1 } as const;

class BlobHandle {
  readonly #bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get bytes(): Uint8Array {
    return this.#bytes;
  }

  slice(start: number, end: number): BlobHandle {
    return new BlobHandle(this.#bytes.slice(start, end));
  }

  getReader(): {
    pull(callback: (status: number, buffer?: ArrayBuffer) => void): void;
    setWakeup(wakeup: () => void): void;
  } {
    let done = false;
    return {
      pull: (callback) => {
        if (done || this.#bytes.byteLength === 0) {
          done = true;
          callback(STATUS.eos);
          return;
        }
        done = true;
        callback(STATUS.continue, this.#bytes.slice().buffer);
      },
      setWakeup() {}
    };
  }
}

function bytesOfPart(part: unknown): Uint8Array {
  if (part instanceof BlobHandle) return part.bytes;
  if (ArrayBuffer.isView(part)) return new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
  if (part instanceof ArrayBuffer) return new Uint8Array(part);
  throw new TypeError("a Blob part must be a BlobHandle, an ArrayBuffer or an ArrayBufferView");
}

function join(parts: readonly unknown[], length?: number): Uint8Array {
  const views = parts.map(bytesOfPart);
  const out = new Uint8Array(length ?? views.reduce((total, view) => total + view.byteLength, 0));
  let at = 0;
  for (const view of views) {
    out.set(view.subarray(0, Math.max(0, out.byteLength - at)), at);
    at += view.byteLength;
  }
  return out;
}

export function blobBinding(rt: Runtime): BindingObject {
  const objects = new Map<string, readonly [BlobHandle, number, string]>();
  return {
    createBlob: (sources: readonly unknown[], length: number) => new BlobHandle(join(sources, length)),
    concat: (buffers: readonly unknown[]) => join(buffers).buffer,
    createBlobFromFilePath(path: string): [BlobHandle, number] | undefined {
      try {
        const bytes = readWholeFile(rt.kernel.sys, path);
        return [new BlobHandle(bytes), bytes.byteLength];
      } catch (error) {
        if (error instanceof SyscallError) return undefined;
        throw error;
      }
    },
    storeDataObject(id: string, handle: BlobHandle, size: number, type: string) {
      objects.set(id, [handle, size, type]);
    },
    getDataObject: (id: string) => objects.get(id),
    revokeObjectURL(url: string) {
      const id = /^blob:nodedata:(.+)$/.exec(url)?.[1];
      if (id !== undefined) objects.delete(id);
    }
  };
}
