// fs_event_wrap's FSEvent over the kernel's inotify, following libuv's Linux backend
// (deps/uv/src/unix/linux.c), and fs.StatWatcher by polling stat as uv_fs_poll does.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { inotifyEvents } from "../../../protocol/src/sys/index.ts";
import type { Path, Statx } from "../../../protocol/src/sys/index.ts";

import { isCallable } from "../builtins.ts";
import type { HostTimer } from "../host.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { decodeBytes, encodeString, encodingNamed } from "./buffer.ts";
import { AsyncWrap } from "./async-wrap.ts";

type Encoding = ReturnType<typeof encodingNamed>;

const { epoll: EPOLL, inotify: IN } = SYSCALL_FLAGS;
const EAGAIN = 11;
const EINVAL = 22;
const READ_SIZE = 4096;
/** What uv_fs_event_start asks inotify for. */
const WATCH_MASK =
  IN.IN_ATTRIB |
  IN.IN_CREATE |
  IN.IN_MODIFY |
  IN.IN_DELETE |
  IN.IN_DELETE_SELF |
  IN.IN_MOVE_SELF |
  IN.IN_MOVED_FROM |
  IN.IN_MOVED_TO;
const CHANGE_BITS = IN.IN_ATTRIB | IN.IN_MODIFY;

const text = new TextDecoder();
const pathText = (path: Path): string => (typeof path === "string" ? path : text.decode(path));
/** uv__basename_r: everything after the last slash. */
const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** One handle on a watch: libuv's uv_fs_event_t queued on a watcher_list. */
type Listener = (eventType: "rename" | "change", filename: string) => void;
/** libuv's watcher_list: the path a descriptor was added for and the handles sharing it. */
type Watch = { readonly path: string; readonly listeners: Set<Listener> };

type FsEventState =
  | { readonly kind: "new" }
  | { readonly kind: "active"; readonly wd: number; readonly listener: Listener }
  | { readonly kind: "closed" };

export function fsEventBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  const { loop } = rt;
  /** One inotify descriptor per process, as libuv keeps one per loop. */
  let inotifyFd = -1;
  const watches = new Map<number, Watch>();

  const drain = (): void => {
    for (;;) {
      let bytes: Uint8Array;
      try {
        bytes = sys.read(inotifyFd, READ_SIZE);
      } catch (error) {
        if (error instanceof SyscallError && error.errno === EAGAIN) return;
        throw error;
      }
      for (const event of inotifyEvents(bytes)) {
        const watch = watches.get(event.wd);
        if (watch === undefined) continue;
        // libuv sets both bits for a mask carrying both kinds; fs_event_wrap then reports rename.
        const eventType = event.mask & ~CHANGE_BITS ? "rename" : "change";
        const filename = event.name === "" ? basename(watch.path) : event.name;
        for (const listener of watch.listeners) {
          loop.post(() => {
            if (watch.listeners.has(listener)) listener(eventType, filename);
          });
        }
      }
    }
  };

  /** uv_fs_event_start: returns the watch descriptor or a negative errno. */
  const addWatch = (path: Path, listener: Listener): number => {
    try {
      if (inotifyFd < 0) {
        inotifyFd = sys.inotify_init1(IN.IN_NONBLOCK | IN.IN_CLOEXEC);
        loop.watch(inotifyFd, EPOLL.EPOLLIN, drain);
      }
      const wd = sys.inotify_add_watch(inotifyFd, path, WATCH_MASK);
      const watch = watches.get(wd) ?? { path: pathText(path), listeners: new Set() };
      watch.listeners.add(listener);
      watches.set(wd, watch);
      return wd;
    } catch (error) {
      if (error instanceof SyscallError) return -error.errno;
      throw error;
    }
  };

  /** uv_fs_event_stop: the descriptor's watch goes once its last handle leaves. */
  const removeWatch = (wd: number, listener: Listener): void => {
    const watch = watches.get(wd);
    if (watch === undefined) return;
    watch.listeners.delete(listener);
    if (watch.listeners.size > 0) return;
    watches.delete(wd);
    try {
      sys.inotify_rm_watch(inotifyFd, wd);
    } catch (error) {
      // The kernel already dropped a watch whose inode went away (IN_IGNORED).
      if (!(error instanceof SyscallError && error.errno === EINVAL)) throw error;
    }
  };

  /** StringBytes::Encode of the event's name in the encoding fs.watch asked for. */
  const encodeName = (name: string, encoding: Encoding): unknown => {
    if (encoding === "utf8") return name;
    if (encoding !== "buffer") return decodeBytes(encodeString(name, "utf8"), encoding);
    const Buffer: unknown = Reflect.get(Object(requireBuiltin(rt, "buffer")), "Buffer");
    const from: unknown = Reflect.get(Object(Buffer), "from");
    return isCallable(from) ? Reflect.apply(from, Buffer, [name, "utf8"]) : name;
  };

  class FSEvent extends AsyncWrap {
    onchange: unknown = undefined;
    #state: FsEventState = { kind: "new" };
    #refed = true;

    /** HandleWrap's "not closing": started and not yet closed. */
    get initialized(): boolean {
      return this.#state.kind === "active";
    }

    start(path: Path, persistent: unknown, _recursive: unknown, encoding: unknown): number {
      if (this.#state.kind !== "new") return -EINVAL;
      const nameEncoding = typeof encoding === "string" ? encodingNamed(encoding) : "utf8";
      const listener: Listener = (eventType, filename) =>
        loop.callback(this, () => {
          const onchange = this.onchange;
          if (isCallable(onchange)) Reflect.apply(onchange, this, [0, eventType, encodeName(filename, nameEncoding)]);
        });
      const wd = addWatch(path, listener);
      if (wd < 0) {
        this.#state = { kind: "closed" };
        return wd;
      }
      this.#state = { kind: "active", wd, listener };
      if (persistent !== true) this.#refed = false;
      this.#updateRef();
      return 0;
    }

    close(callback?: unknown): void {
      const state = this.#state;
      if (state.kind === "closed") return;
      if (state.kind === "active") removeWatch(state.wd, state.listener);
      this.#state = { kind: "closed" };
      this.#updateRef();
      if (isCallable(callback)) loop.post(() => loop.callback(this, () => callback.call(this)));
    }

    ref(): void {
      this.#refed = true;
      this.#updateRef();
    }

    unref(): void {
      this.#refed = false;
      this.#updateRef();
    }

    hasRef(): boolean {
      return this.#refed;
    }

    getAsyncId(): number {
      return -1;
    }

    #updateRef(): void {
      if (this.#refed && this.#state.kind === "active") loop.ref(this);
      else loop.unref(this);
    }
  }

  return { FSEvent };
}

/** One uv_fs_poll run: the last good stat, and libuv's `busy_polling` (0 before the first stat, 1 after a good one, else the errno). */
type Poll = {
  readonly path: Path;
  readonly interval: number;
  readonly startedAt: number;
  last: Statx | undefined;
  status: number;
  timer: HostTimer | undefined;
};

export type StatWatcherDeps = {
  readonly stat: (path: Path) => Statx;
  readonly pack: (st: Statx, into: Float64Array | BigInt64Array, offset: number) => unknown;
  readonly statValues: Float64Array;
  readonly bigintStatValues: BigInt64Array;
};

/** uv_fs_poll's statbuf_eq over the statx fields libuv copies. */
function sameStat(a: Statx, b: Statx): boolean {
  return (
    a.stx_ctime_sec === b.stx_ctime_sec &&
    a.stx_ctime_nsec === b.stx_ctime_nsec &&
    a.stx_mtime_sec === b.stx_mtime_sec &&
    a.stx_mtime_nsec === b.stx_mtime_nsec &&
    a.stx_btime_sec === b.stx_btime_sec &&
    a.stx_btime_nsec === b.stx_btime_nsec &&
    a.stx_size === b.stx_size &&
    a.stx_mode === b.stx_mode &&
    a.stx_uid === b.stx_uid &&
    a.stx_gid === b.stx_gid &&
    a.stx_ino === b.stx_ino &&
    a.stx_dev_major === b.stx_dev_major &&
    a.stx_dev_minor === b.stx_dev_minor
  );
}

/** fs.StatWatcher: polls stat on a host timer and reports `onchange(status, [curr..., prev...])` as node_stat_watcher.cc does. */
export function statWatcherClass(rt: Runtime, deps: StatWatcherDeps): new (bigint: unknown) => object {
  const { loop, host } = rt;

  return class StatWatcher extends AsyncWrap {
    onchange: unknown = undefined;
    readonly #bigint: boolean;
    #poll: Poll | undefined;
    #refed = true;

    constructor(bigint: unknown) {
      super();
      this.#bigint = bigint === true;
    }

    start(path: Path, interval: number): number {
      if (this.#poll !== undefined) return 0;
      const poll: Poll = {
        path,
        interval: interval > 0 ? interval : 1,
        startedAt: loop.now(),
        last: undefined,
        status: 0,
        timer: undefined
      };
      this.#poll = poll;
      loop.post(() => this.#check(poll));
      this.#updateRef();
      return 0;
    }

    close(callback?: unknown): void {
      const poll = this.#poll;
      if (poll === undefined) return;
      poll.timer?.cancel();
      this.#poll = undefined;
      this.#updateRef();
      if (isCallable(callback)) loop.post(() => loop.callback(this, () => callback.call(this)));
    }

    ref(): void {
      this.#refed = true;
      this.#updateRef();
    }

    unref(): void {
      this.#refed = false;
      this.#updateRef();
    }

    hasRef(): boolean {
      return this.#refed;
    }

    getAsyncId(): number {
      return -1;
    }

    /** poll_cb: report a new error once, or a good stat that differs from the last one. */
    #check(poll: Poll): void {
      if (this.#poll !== poll) return;
      let current: Statx | undefined;
      let status = 0;
      try {
        current = deps.stat(poll.path);
      } catch (error) {
        if (!(error instanceof SyscallError)) throw error;
        status = -error.errno;
      }
      if (current === undefined) {
        if (poll.status !== status) {
          poll.status = status;
          this.#report(status, undefined, poll.last);
        }
      } else {
        if (poll.status < 0 || (poll.last !== undefined && !sameStat(poll.last, current)))
          this.#report(0, current, poll.last);
        poll.last = current;
        poll.status = 1;
      }
      if (this.#poll !== poll) return;
      const delay = poll.interval - ((loop.updateTime() - poll.startedAt) % poll.interval);
      poll.timer = host.setTimer(() => loop.post(() => this.#check(poll)), delay);
    }

    #report(status: number, current: Statx | undefined, previous: Statx | undefined): void {
      const values = this.#bigint ? deps.bigintStatValues : deps.statValues;
      const half = values.length / 2;
      for (const [st, offset] of [
        [current, 0],
        [previous, half]
      ] as const) {
        if (st === undefined) {
          if (values instanceof BigInt64Array) values.fill(0n, offset, offset + half);
          else values.fill(0, offset, offset + half);
        } else deps.pack(st, values, offset);
      }
      loop.callback(this, () => {
        const onchange = this.onchange;
        if (isCallable(onchange)) Reflect.apply(onchange, this, [status, values]);
      });
    }

    #updateRef(): void {
      if (this.#refed && this.#poll !== undefined) loop.ref(this);
      else loop.unref(this);
    }
  };
}
