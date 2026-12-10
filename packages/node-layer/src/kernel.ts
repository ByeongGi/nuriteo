import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import type { AsyncSys, Sys } from "../../protocol/src/sys/index.ts";

/** One process's view of the kernel: blocking calls on `sync`, the event loop's wait on `park`. */
export type Kernel = {
  readonly sys: Sys;
  readonly park: AsyncSys;
};

export type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly errno: number };

/** Runs a syscall and turns a `SyscallError` into its Linux errno; anything else propagates. */
export function attempt<T>(call: () => T): Outcome<T> {
  try {
    return { ok: true, value: call() };
  } catch (error) {
    if (error instanceof SyscallError) return { ok: false, errno: error.errno };
    throw error;
  }
}

export function errnoOf(error: unknown): number {
  if (error instanceof SyscallError) return error.errno;
  throw error;
}
