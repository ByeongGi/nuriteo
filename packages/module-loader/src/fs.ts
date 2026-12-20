/**
 * The resolver is written once as generators that yield filesystem requests. A driver answers
 * them from a synchronous filesystem (a process worker's blocking syscalls, or Node's `fs` in
 * tests) or an asynchronous one (the main thread's syscall client), so the same algorithm
 * runs on both sides of the kernel.
 */

/** What `stat` reports after following symlinks; anything that is not a directory counts as a file, as in Node's `internalModuleStat`. */
export type EntryKind = "file" | "directory";
export type LinkKind = EntryKind | "symlink";

export type FsRequest =
  | { readonly op: "stat"; readonly path: string }
  | { readonly op: "lstat"; readonly path: string }
  | { readonly op: "readlink"; readonly path: string }
  | { readonly op: "readText"; readonly path: string };

export type FsReply =
  | { readonly op: "stat"; readonly kind: EntryKind | null }
  | { readonly op: "lstat"; readonly kind: LinkKind | null }
  | { readonly op: "readlink"; readonly target: string | null }
  | { readonly op: "readText"; readonly text: string | null | ReadFailure };

export type Effect<T> = Generator<FsRequest, T, FsReply>;

/** A file that exists but could not be read: the errno's name (`ELOOP`) and number. */
export type ReadFailure = { readonly code: string; readonly errno: number };

/**
 * A missing path, or one the process cannot reach, is `null`; the resolver treats both as absent, as Node does.
 * `readText` is narrower, as Node 26's package.json reader is: only ENOENT, ENOTDIR and EISDIR (or a path
 * that is not a regular file) are absent, and any other failure is a ReadFailure.
 */
export type SyncFs = {
  stat(path: string): EntryKind | null;
  lstat(path: string): LinkKind | null;
  readlink(path: string): string | null;
  readText(path: string): string | null | ReadFailure;
};

export type AsyncFs = { readonly [K in keyof SyncFs]: (path: string) => Promise<ReturnType<SyncFs[K]>> };

class FsReplyMismatch extends Error {
  constructor(expected: FsRequest["op"], got: FsReply["op"]) {
    super(`filesystem driver answered ${got} to a ${expected} request`);
  }
}

export function* stat(path: string): Effect<EntryKind | null> {
  const reply = yield { op: "stat", path };
  if (reply.op !== "stat") throw new FsReplyMismatch("stat", reply.op);
  return reply.kind;
}

export function* lstat(path: string): Effect<LinkKind | null> {
  const reply = yield { op: "lstat", path };
  if (reply.op !== "lstat") throw new FsReplyMismatch("lstat", reply.op);
  return reply.kind;
}

export function* readlink(path: string): Effect<string | null> {
  const reply = yield { op: "readlink", path };
  if (reply.op !== "readlink") throw new FsReplyMismatch("readlink", reply.op);
  return reply.target;
}

export function* readText(path: string): Effect<string | null | ReadFailure> {
  const reply = yield { op: "readText", path };
  if (reply.op !== "readText") throw new FsReplyMismatch("readText", reply.op);
  return reply.text;
}

function answer(fs: SyncFs, request: FsRequest): FsReply {
  switch (request.op) {
    case "stat":
      return { op: "stat", kind: fs.stat(request.path) };
    case "lstat":
      return { op: "lstat", kind: fs.lstat(request.path) };
    case "readlink":
      return { op: "readlink", target: fs.readlink(request.path) };
    case "readText":
      return { op: "readText", text: fs.readText(request.path) };
  }
}

async function answerAsync(fs: AsyncFs, request: FsRequest): Promise<FsReply> {
  switch (request.op) {
    case "stat":
      return { op: "stat", kind: await fs.stat(request.path) };
    case "lstat":
      return { op: "lstat", kind: await fs.lstat(request.path) };
    case "readlink":
      return { op: "readlink", target: await fs.readlink(request.path) };
    case "readText":
      return { op: "readText", text: await fs.readText(request.path) };
  }
}

/** Counts every request a driver answered, so callers can attribute time to filesystem work. */
export type FsCounter = { requests: number };

export function runSync<T>(effect: Effect<T>, fs: SyncFs, counter?: FsCounter): T {
  let step = effect.next();
  while (step.done !== true) {
    if (counter !== undefined) counter.requests += 1;
    step = effect.next(answer(fs, step.value));
  }
  return step.value;
}

export async function runAsync<T>(effect: Effect<T>, fs: AsyncFs, counter?: FsCounter): Promise<T> {
  let step = effect.next();
  while (step.done !== true) {
    if (counter !== undefined) counter.requests += 1;
    step = effect.next(await answerAsync(fs, step.value));
  }
  return step.value;
}
