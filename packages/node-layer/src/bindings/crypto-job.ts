// CryptoJob<Traits>::Run as src/crypto/crypto_util.h defines it: kCryptoJobSync returns
// [err, result]; kCryptoJobAsync does the work on a later turn of the loop (the layer has no thread
// pool) and hands [err, result] to the job's `ondone`, as AfterThreadPoolWork does; kCryptoJobWebCrypto
// returns a promise that AfterThreadPoolWork settles: resolved with ToWebCryptoJobResult(result), or
// rejected with CreateWebCryptoJobError(err), an OperationError DOMException whose cause is err.
import type { Runtime } from "../runtime.ts";
import { resourceFor } from "./async-wrap.ts";

export const JOB = { async: 0, sync: 1, webCrypto: 2 } as const;

/** An error a sync job throws from run() instead of returning, as when DeriveBits throws with can_throw. */
export class ThrowFromRun extends Error {
  readonly error: unknown;
  constructor(error: unknown) {
    super("thrown from run()");
    this.error = error;
  }
}

export type JobHost = { ondone: unknown };

/** GetCryptoJobMode: a uint32 no greater than kCryptoJobWebCrypto. */
export function jobMode(value: unknown): number {
  if (value !== JOB.async && value !== JOB.sync && value !== JOB.webCrypto)
    throw new Error("crypto binding: mode must be a CryptoJobMode");
  return value;
}

/** CreateWebCryptoJobError: new DOMException(message, { name: 'OperationError', cause }). */
export function webCryptoJobError(rt: Runtime, cause: unknown): unknown {
  const DOMException = rt.perContextExports["DOMException"] as
    | (new (message: string, options: object) => Error)
    | undefined;
  if (typeof DOMException !== "function") return cause;
  return new DOMException("The operation failed for an operation-specific reason", { name: "OperationError", cause });
}

/** ToWebCryptoJobResult: an ArrayBuffer as it is, a Buffer as its ArrayBuffer, any other object or boolean as it is. */
function toWebCryptoResult(value: unknown): unknown {
  if (value instanceof ArrayBuffer) return value;
  if (value instanceof Uint8Array) {
    if (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength) return value.buffer;
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return value;
}

/**
 * ResolveWebCrypto: resolving reads `then` from the value, so an object without its own `then` gets
 * an own undefined one for the resolution (a user's Object.prototype.then is never called).
 */
function resolveWebCrypto(resolve: (value: unknown) => void, reject: (error: unknown) => void, value: unknown): void {
  let shadowed = false;
  if (typeof value === "object" && value !== null && !Object.prototype.hasOwnProperty.call(value, "then")) {
    try {
      Object.defineProperty(value, "then", { value: undefined, writable: true, enumerable: false, configurable: true });
      shadowed = true;
    } catch (error) {
      reject(error);
      return;
    }
  }
  try {
    resolve(value);
  } finally {
    if (shadowed) Reflect.deleteProperty(value as object, "then");
  }
}

/**
 * Runs `work` for a job in `mode`. `work` returns the result or throws the job's error; a
 * `ThrowFromRun` error is thrown by a sync run() and passed on as the error of an async one. Work
 * returning a promise is async only (the browser's SubtleCrypto). `webCryptoResult` turns the
 * result into what the WebCrypto mode resolves with, when that differs from the async result.
 */
export function runJob(
  rt: Runtime,
  job: JobHost,
  mode: number,
  work: () => unknown,
  webCryptoResult?: (result: unknown) => unknown
): unknown {
  if (mode === JOB.sync) {
    try {
      const result = work();
      if (result instanceof Promise) throw new Error("crypto job: a sync job cannot wait for a promise");
      return [undefined, result];
    } catch (error) {
      if (error instanceof ThrowFromRun) throw error.error;
      return [error, undefined];
    }
  }
  // lib/ runs a job as it makes it, so the frame now is the one CryptoJob (an AsyncWrap) records.
  const resource = resourceFor(job);
  const handle = {};
  rt.loop.ref(handle);
  let settle: (failed: boolean, error: unknown, result: unknown) => void;
  let promise: Promise<unknown> | undefined;
  if (mode === JOB.webCrypto) {
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    settle = (failed, error, result) => {
      if (failed) {
        reject(webCryptoJobError(rt, error));
        return;
      }
      let value: unknown;
      try {
        value = toWebCryptoResult(webCryptoResult === undefined ? result : webCryptoResult(result));
      } catch (thrown) {
        reject(webCryptoJobError(rt, thrown));
        return;
      }
      resolveWebCrypto(resolve, reject, value);
    };
  } else {
    settle = (_failed, error, result) => {
      const ondone = job.ondone;
      if (typeof ondone === "function") Reflect.apply(ondone, job, [error, result]);
    };
  }
  const finish = (failed: boolean, error: unknown, result: unknown): void => {
    rt.loop.unref(handle);
    rt.loop.callback(resource, () => settle(failed, error, result));
  };
  rt.loop.post(() => {
    Promise.resolve()
      .then(work)
      .then(
        (result) => finish(false, undefined, result),
        (error: unknown) => finish(true, error instanceof ThrowFromRun ? error.error : error, undefined)
      );
  });
  return promise;
}
