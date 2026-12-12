// CryptoJob<Traits>::Run as src/crypto/crypto_util.h defines it: kCryptoJobSync returns
// [err, result]; kCryptoJobAsync does the work on a later turn of the loop (the layer has no thread
// pool) and hands [err, result] to the job's `ondone`, as AfterThreadPoolWork does.
import type { Runtime } from "../runtime.ts";
import { resourceFor } from "./async-wrap.ts";

export const JOB = { async: 0, sync: 1 } as const;

/** An error a sync job throws from run() instead of returning, as when DeriveBits throws with can_throw. */
export class ThrowFromRun extends Error {
  readonly error: unknown;
  constructor(error: unknown) {
    super("thrown from run()");
    this.error = error;
  }
}

export type JobHost = { ondone: unknown };

/**
 * Runs `work` for a job in `mode`. `work` returns the result or throws the job's error; a
 * `ThrowFromRun` error is thrown by a sync run() and passed on as the error of an async one. Work
 * returning a promise is async only (the browser's SubtleCrypto).
 */
export function runJob(rt: Runtime, job: JobHost, mode: number, work: () => unknown): unknown {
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
  const finish = (error: unknown, result: unknown): void => {
    rt.loop.unref(handle);
    rt.loop.callback(resource, () => {
      const ondone = job.ondone;
      if (typeof ondone === "function") Reflect.apply(ondone, job, [error, result]);
    });
  };
  rt.loop.post(() => {
    Promise.resolve()
      .then(work)
      .then(
        (result) => finish(undefined, result),
        (error: unknown) => finish(error instanceof ThrowFromRun ? error.error : error, undefined)
      );
  });
  return undefined;
}
