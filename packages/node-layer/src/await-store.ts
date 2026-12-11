// Await plans (async-context.ts) kept as files in the guest's own file system, so every process
// reuses the plan the first one made for a source, and a session reuses the last one's where the
// product keeps `/` in OPFS. A file per slot: `<key>\n<payload hash>\n<payload JSON>`, written
// under a per-thread scratch name and renamed over the slot, so a reader sees a whole entry or none, and two processes
// writing at once leave one whole entry. An entry whose key or payload hash does not match is a miss.

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";
import type { AwaitPlan, AwaitPlanStore } from "./async-context.ts";
import { contentHash } from "./async-context.ts";
import { readWholeFile } from "./kernel.ts";

const { open: O, at: AT } = SYSCALL_FLAGS;

export const AWAIT_STORE_DIR = "/home/user/.cache/nuriteo/await-plans";
/** Slots are the first three hex digits of the key's hash: at most 4,096 files; a new plan replaces the one in its slot. */
const SLOT_DIGITS = 3;
/** Larger entries are not kept, which bounds the directory at 4,096 × 32 KiB. A plan is about 20 bytes per `await`. */
export const MAX_ENTRY_BYTES = 32 * 1024;

const stores = new WeakMap<Sys, AwaitPlanStore>();

/** The store for the process `sys` belongs to; one per process. */
export function guestAwaitStore(sys: Sys): AwaitPlanStore {
  const known = stores.get(sys);
  if (known !== undefined) return known;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const slotPath = (key: string): string => `${AWAIT_STORE_DIR}/${contentHash(key).slice(0, SLOT_DIGITS)}`;
  let writable = true;
  let dirMade = false;

  const store: AwaitPlanStore = {
    read(key) {
      let entry: string;
      try {
        entry = decoder.decode(readWholeFile(sys, slotPath(key)));
      } catch {
        return undefined;
      }
      const keyEnd = entry.indexOf("\n");
      const sumEnd = entry.indexOf("\n", keyEnd + 1);
      if (keyEnd < 0 || sumEnd < 0 || entry.slice(0, keyEnd) !== key) return undefined;
      const payload = entry.slice(sumEnd + 1);
      if (contentHash(payload) !== entry.slice(keyEnd + 1, sumEnd)) return undefined;
      try {
        const plan: unknown = JSON.parse(payload);
        return plan === null || Array.isArray(plan) ? (plan as AwaitPlan | null) : undefined;
      } catch {
        return undefined;
      }
    },
    write(key, plan) {
      if (!writable) return;
      if (!dirMade) {
        dirMade = true;
        let path = "";
        for (const part of AWAIT_STORE_DIR.split("/").slice(1)) {
          path += `/${part}`;
          try {
            sys.mkdirat(AT.AT_FDCWD, path, 0o755);
          } catch {
            // EEXIST, or a failure the write below meets.
          }
        }
      }
      const payload = JSON.stringify(plan);
      const bytes = encoder.encode(`${key}\n${contentHash(payload)}\n${payload}`);
      if (bytes.byteLength > MAX_ENTRY_BYTES) return;
      const target = slotPath(key);
      // One scratch name per thread, reused: a thread killed mid-write leaves one file, truncated by the next writer.
      const temporary = `${AWAIT_STORE_DIR}/.writing-${sys.gettid()}`;
      try {
        const fd = sys.openat(AT.AT_FDCWD, temporary, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
        try {
          for (let done = 0; done < bytes.byteLength; ) done += sys.write(fd, bytes.subarray(done));
        } finally {
          sys.close(fd);
        }
        sys.renameat2(AT.AT_FDCWD, temporary, AT.AT_FDCWD, target, 0);
      } catch {
        // A read-only or full file system keeps no plans; this process stops trying.
        writable = false;
        try {
          sys.unlinkat(AT.AT_FDCWD, temporary, 0);
        } catch {
          // Never created.
        }
      }
    }
  };
  stores.set(sys, store);
  return store;
}
