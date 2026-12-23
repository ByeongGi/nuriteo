// Await plans (async-context.ts) kept as files in the guest's own file system, so every process
// reuses the plan the first one made for a source, and a session reuses the last one's where the
// product keeps `/` in OPFS. A file per slot: `<key>\n<payload hash>\n<payload JSON>`, written
// under a per-thread scratch name and renamed over the slot, so a reader sees a whole entry or none, and two processes
// writing at once leave one whole entry. An entry whose key or payload hash does not match is a miss.
//
// A key may sit in any of SLOT_CHOICES slots, and a write takes the first that is free, holds the same key, or holds a key of
// another rewriter version, so two sources whose keys share a slot do not keep evicting each other: with one slot per key, a
// session's few hundred plans left about a dozen such pairs, each planned again in every process (TypeScript's 6 MB
// typescript.js among them, about 185 ms of parsing in `next build` each time).

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";
import type { AwaitPlan, AwaitPlanStore } from "./async-context.ts";
import { contentHash } from "./async-context.ts";
import { readWholeFile } from "./kernel.ts";

const { open: O, at: AT } = SYSCALL_FLAGS;

export const AWAIT_STORE_DIR = "/home/user/.cache/nuriteo/await-plans";
/** Slots are named by three hex digits of the key's hash: at most 4,096 files. */
const SLOT_DIGITS = 3;
/** The slots a key may use, from disjoint digits of its hash; with all of them taken by live keys, a new plan replaces the first. */
const SLOT_CHOICES = 4;
/** Larger entries are not kept, which bounds the directory at 4,096 × 32 KiB. A plan is about 20 bytes per `await`. */
export const MAX_ENTRY_BYTES = 32 * 1024;

const stores = new WeakMap<Sys, AwaitPlanStore>();

/** The store for the process `sys` belongs to; one per process. */
export function guestAwaitStore(sys: Sys): AwaitPlanStore {
  const known = stores.get(sys);
  if (known !== undefined) return known;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const slotPaths = (key: string): string[] => {
    const hash = contentHash(key);
    return Array.from(
      { length: SLOT_CHOICES },
      (_, choice) => `${AWAIT_STORE_DIR}/${hash.slice(choice * SLOT_DIGITS, (choice + 1) * SLOT_DIGITS)}`
    );
  };
  /** The entry in the slot at `path`, split at its first two line breaks; undefined when there is none or it is damaged. */
  const entryAt = (path: string): { key: string; sum: string; payload: string } | undefined => {
    let entry: string;
    try {
      entry = decoder.decode(readWholeFile(sys, path));
    } catch {
      return undefined;
    }
    const keyEnd = entry.indexOf("\n");
    const sumEnd = entry.indexOf("\n", keyEnd + 1);
    return keyEnd < 0 || sumEnd < 0
      ? undefined
      : { key: entry.slice(0, keyEnd), sum: entry.slice(keyEnd + 1, sumEnd), payload: entry.slice(sumEnd + 1) };
  };
  /** A key is `<rewriter version>-<source hash>` (async-context.ts); an entry of another version is never read again. */
  const version = (key: string): string => key.slice(0, key.lastIndexOf("-") + 1);
  let writable = true;
  let dirMade = false;

  const store: AwaitPlanStore = {
    read(key) {
      for (const path of slotPaths(key)) {
        const entry = entryAt(path);
        if (entry?.key !== key) continue;
        if (contentHash(entry.payload) !== entry.sum) return undefined;
        try {
          const plan: unknown = JSON.parse(entry.payload);
          return plan === null || Array.isArray(plan) ? (plan as AwaitPlan | null) : undefined;
        } catch {
          return undefined;
        }
      }
      return undefined;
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
      const paths = slotPaths(key);
      const target =
        paths.find((path) => {
          const held = entryAt(path)?.key;
          return held === undefined || held === key || version(held) !== version(key);
        }) ?? paths[0];
      if (target === undefined) return;
      // One scratch name per thread, reused: a thread killed mid-write leaves one file, truncated by the next writer.
      const temporary = `${AWAIT_STORE_DIR}/.writing-${sys.gettid()}`;
      try {
        const fd = sys.openat(AT.AT_FDCWD, temporary, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
        try {
          for (let done = 0; done < bytes.byteLength;) done += sys.write(fd, bytes.subarray(done));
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
