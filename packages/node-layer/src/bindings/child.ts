// process_wrap and spawn_sync over nuriteo_spawn: posix_spawn with file actions, the child reaped
// with wait4 when SIGCHLD arrives (async) or in a ppoll loop on the blocking slot (sync). fork's IPC
// channel is one end of a socketpair, the other dup'd to the slot NODE_CHANNEL_FD names.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS, SYSCALL_NUMBERS } from "../../../protocol/src/syscall-abi.ts";
import { waitStatus } from "../../../protocol/src/sys/index.ts";
import type { Pollfd, SpawnAction, SpawnBlock, WaitStatus } from "../../../protocol/src/sys/index.ts";
import { searchPath } from "../../../process-runtime/src/exec.ts";

import { isCallable } from "../builtins.ts";
import { envPairs } from "../env.ts";
import { SIGNAL_CONSTANTS } from "../generated/node-data.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { bytesOf } from "./buffer.ts";
import { negativeErrno } from "./process.ts";
import { AsyncWrap } from "./async-wrap.ts";

const { at: AT, fcntl: F, open: O, poll: POLL, signal: SIG, socket: SOCK, wait: WAIT } = SYSCALL_FLAGS;
const READ_SIZE = 65536;
/** Every signal bit: a child starts with default dispositions, as libuv's uv__process_child_init resets them. */
const ALL_SIGNALS = (1n << 64n) - 1n;
/** How often a spawnSync with a timeout looks whether its child ended, once no pipe is left to wait on. */
const REAP_INTERVAL_MS = 10;
/** Where a stdio source that a lower-numbered dup2 would clobber is parked during the spawn. */
const PARKED_FD_FLOOR = 64;

const SIGNAL_NAMES = new Map<number, string>(Object.entries(SIGNAL_CONSTANTS).map(([name, number]) => [number, name]));
const signalName = (signal: number): string => SIGNAL_NAMES.get(signal) ?? "";

/** The parent side of a stream handle (pipe_wrap.Pipe, tty_wrap.TTY) the child's descriptor attaches to. */
type StreamHandle = { readonly fd: number; open(fd: number): number };

/** One slot of `options.stdio`, as lib/internal/child_process.js getValidStdio lays it out. */
type Stdio =
  | { readonly kind: "ignore" }
  | { readonly kind: "pipe"; readonly handle: StreamHandle | undefined; readonly input: Uint8Array | undefined }
  | { readonly kind: "fd"; readonly fd: number }
  | { readonly kind: "ipc"; readonly handle: StreamHandle | undefined };

function isStreamHandle(value: unknown): value is StreamHandle {
  return typeof value === "object" && value !== null && "open" in value && "fd" in value;
}

function parseStdio(value: unknown): Stdio[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry: unknown, index): Stdio => {
    const slot = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    switch (slot["type"]) {
      case "ignore":
        return { kind: "ignore" };
      case "pipe":
      case "overlapped": {
        if (slot["ipc"] === true)
          return { kind: "ipc", handle: isStreamHandle(slot["handle"]) ? slot["handle"] : undefined };
        const input = slot["input"];
        return {
          kind: "pipe",
          handle: isStreamHandle(slot["handle"]) ? slot["handle"] : undefined,
          input: ArrayBuffer.isView(input) ? bytesOf(input) : undefined
        };
      }
      case "inherit":
      case "fd":
        return { kind: "fd", fd: typeof slot["fd"] === "number" ? slot["fd"] : index };
      case "wrap": {
        const handle = slot["handle"];
        return { kind: "fd", fd: isStreamHandle(handle) ? handle.fd : -1 };
      }
      default:
        throw new TypeError(`stdio[${index}] has unknown type ${String(slot["type"])}`);
    }
  });
}

/** process_wrap.cc ProcessFlags, which Node 26 exports as process_wrap.constants. */
const PROCESS_FLAGS = {
  kProcessFlagDetached: 1,
  kProcessFlagWindowsHide: 2,
  kProcessFlagWindowsVerbatimArguments: 4
} as const;

/** What both bindings read from the options lib/child_process.js builds. */
type SpawnOptions = {
  readonly file: string;
  readonly args: readonly string[];
  readonly envPairs: readonly string[];
  readonly cwd: string | undefined;
  readonly detached: boolean;
  readonly uid: number | undefined;
  readonly gid: number | undefined;
  readonly stdio: readonly Stdio[];
};

function parseOptions(value: unknown): SpawnOptions {
  const options = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const strings = (entry: unknown): string[] => (Array.isArray(entry) ? entry.map(String) : []);
  const cwd = options["cwd"];
  return {
    file: String(options["file"]),
    args: strings(options["args"]),
    envPairs: strings(options["envPairs"]),
    cwd: typeof cwd === "string" && cwd !== "" ? cwd : undefined,
    detached: options["detached"] === true,
    uid: typeof options["uid"] === "number" ? options["uid"] : undefined,
    gid: typeof options["gid"] === "number" ? options["gid"] : undefined,
    stdio: parseStdio(options["stdio"])
  };
}

/** The parent's end of a pipe or socketpair the spawn created for stdio slot `index`. */
type ParentEnd = {
  readonly index: number;
  readonly fd: number;
  readonly direction: "to-child" | "from-child" | "both";
  readonly stdio: Extract<Stdio, { kind: "pipe" | "ipc" }>;
};

/** A spawn ready to run: the image path, the block, and the descriptors to settle either way. */
type Prepared = {
  readonly path: string;
  readonly block: SpawnBlock;
  readonly parentEnds: readonly ParentEnd[];
  /** Child pipe ends and parked sources: the parent closes them once the child has its copies. */
  readonly transient: readonly number[];
};

function closeAll(rt: Runtime, fds: Iterable<number>): void {
  for (const fd of fds) negativeErrno(() => rt.kernel.sys.close(fd));
}

/**
 * Builds the file actions for `options.stdio` (pipes created here; sources a lower dup2 would
 * overwrite are first parked above PARKED_FD_FLOOR), resolves the file on the child's PATH, and
 * checks the credentials. Throws `SyscallError`; on a throw every descriptor it made is closed.
 */
function prepare(rt: Runtime, options: SpawnOptions): Prepared {
  const { sys } = rt.kernel;
  if (
    (options.uid !== undefined && options.uid !== sys.getuid()) ||
    (options.gid !== undefined && options.gid !== sys.getgid())
  ) {
    throw new SyscallError(SYSCALL_NUMBERS.nuriteo_spawn, ERRNO.EPERM);
  }
  const made: number[] = [];
  try {
    const parentEnds: ParentEnd[] = [];
    const transient: number[] = [];
    const actions: SpawnAction[] = [];
    const count = options.stdio.length;
    options.stdio.forEach((slot, index) => {
      switch (slot.kind) {
        case "ignore":
          actions.push({
            kind: "open",
            fd: index,
            path: "/dev/null",
            flags: index === 0 ? O.O_RDONLY : O.O_RDWR,
            mode: 0
          });
          return;
        case "pipe": {
          const [read, write] = sys.pipe2(O.O_CLOEXEC);
          made.push(read, write);
          const toChild = index === 0;
          parentEnds.push({
            index,
            fd: toChild ? write : read,
            direction: toChild ? "to-child" : "from-child",
            stdio: slot
          });
          transient.push(toChild ? read : write);
          actions.push({ kind: "dup2", from: toChild ? read : write, to: index });
          return;
        }
        case "fd": {
          // uv__process_child_init clears O_NONBLOCK on an inherited stdio descriptor; the description is shared, so do it here.
          if (index <= 2) sys.fcntl(slot.fd, F.F_SETFL, sys.fcntl(slot.fd, F.F_GETFL, 0) & ~O.O_NONBLOCK);
          let from = slot.fd;
          if (from !== index && from < count) {
            from = sys.fcntl(from, F.F_DUPFD_CLOEXEC, PARKED_FD_FLOOR);
            made.push(from);
            transient.push(from);
          }
          actions.push({ kind: "dup2", from, to: index });
          return;
        }
        case "ipc": {
          const [parent, child] = sys.socketpair(SOCK.AF_UNIX, SOCK.SOCK_STREAM | SOCK.SOCK_CLOEXEC, 0);
          made.push(parent, child);
          parentEnds.push({ index, fd: parent, direction: "both", stdio: slot });
          transient.push(child);
          actions.push({ kind: "dup2", from: child, to: index });
          return;
        }
      }
    });
    if (options.cwd !== undefined) actions.push({ kind: "chdir", path: options.cwd });
    const pathVariable = options.envPairs.find((pair) => pair.startsWith("PATH="))?.slice(5);
    const path = searchPath(sys, options.file, pathVariable);
    const block: SpawnBlock = {
      argv: options.args,
      envp: options.envPairs,
      actions,
      sigdefault: ALL_SIGNALS,
      sigmask: 0n,
      ...(options.detached ? { setsid: true } : {})
    };
    return { path, block, parentEnds, transient };
  } catch (error) {
    closeAll(rt, made);
    throw error;
  }
}

/** Runs the prepared spawn; on failure closes every descriptor `prepare` made. */
function launch(rt: Runtime, prepared: Prepared): number {
  try {
    return rt.kernel.sys.nuriteo_spawn(AT.AT_FDCWD, prepared.path, prepared.block);
  } catch (error) {
    closeAll(rt, [...prepared.transient, ...prepared.parentEnds.map((end) => end.fd)]);
    throw error;
  }
}

/** libuv's exit report: WEXITSTATUS, or 0 and the terminating signal. */
function exitReport(status: WaitStatus): { readonly code: number; readonly signal: number } {
  if (status.kind === "exited") return { code: status.code, signal: 0 };
  if (status.kind === "signaled") return { code: 0, signal: status.signal };
  return { code: 0, signal: 0 };
}

function asErrno(error: unknown): number {
  if (error instanceof SyscallError) return -error.errno;
  throw error;
}

export function childBindings(rt: Runtime): { process_wrap: BindingObject; spawn_sync: BindingObject } {
  const { sys } = rt.kernel;
  const { loop } = rt;
  const children = new Map<number, Process>();
  let reaping = false;

  /** uv__wait_children: one WNOHANG wait4 per live child after each SIGCHLD. */
  const reap = (): void => {
    for (const [pid, child] of [...children]) {
      let reaped;
      try {
        reaped = sys.wait4(pid, WAIT.WNOHANG);
      } catch (error) {
        if (error instanceof SyscallError && error.errno === ERRNO.ECHILD) {
          children.delete(pid);
          continue;
        }
        throw error;
      }
      if (reaped.pid === pid && reaped.wstatus !== null) child.exited(waitStatus(reaped.wstatus));
    }
  };

  /** uv_process_t. */
  class Process extends AsyncWrap {
    pid: number | undefined = undefined;
    onexit: unknown = undefined;
    #refed = true;
    #running = false;
    #closed = false;

    /**
     * Node 26 ProcessWrap::Spawn: (file, args, cwd, envPairs, stdio, flags, uid, gid), flags being
     * process_wrap.constants' kProcessFlag* bits; only kProcessFlagDetached means anything off Windows.
     */
    spawn(
      file: unknown,
      args: unknown,
      cwd: unknown,
      envPairs: unknown,
      stdio: unknown,
      flags: unknown,
      uid: unknown,
      gid: unknown
    ): number {
      if (!reaping) {
        rt.signals.listen(SIG.SIGCHLD, reap);
        reaping = true;
      }
      const options = parseOptions({
        file,
        args,
        cwd,
        envPairs,
        stdio,
        detached: ((Number(flags) >>> 0) & PROCESS_FLAGS.kProcessFlagDetached) !== 0,
        uid,
        gid
      });
      let prepared: Prepared;
      let pid: number;
      try {
        prepared = prepare(rt, options);
        pid = launch(rt, prepared);
      } catch (error) {
        return asErrno(error);
      }
      closeAll(rt, prepared.transient);
      for (const end of prepared.parentEnds) end.stdio.handle?.open(end.fd);
      this.pid = pid;
      this.#running = true;
      children.set(pid, this);
      this.#updateRef();
      return 0;
    }

    kill(signal: number): number {
      const pid = this.pid;
      if (pid === undefined || !this.#running) return -ERRNO.ESRCH;
      return negativeErrno(() => sys.kill(pid, signal));
    }

    exited(status: WaitStatus): void {
      if (this.pid !== undefined) children.delete(this.pid);
      this.#running = false;
      this.#updateRef();
      const { code, signal } = exitReport(status);
      const onexit = this.onexit;
      if (isCallable(onexit)) loop.callback(this, () => onexit.call(this, code, signalName(signal)));
    }

    close(callback?: unknown): void {
      if (this.#closed) return;
      this.#closed = true;
      if (this.pid !== undefined) children.delete(this.pid);
      this.#running = false;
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
      if (this.#running && this.#refed && !this.#closed) loop.ref(this);
      else loop.unref(this);
    }
  }

  const toBuffer = (bytes: Uint8Array): unknown => {
    const Buffer: unknown = Reflect.get(Object(requireBuiltin(rt, "buffer")), "Buffer");
    const from: unknown = Reflect.get(Object(Buffer), "from");
    return isCallable(from) ? Reflect.apply(from, Buffer, [bytes.buffer, bytes.byteOffset, bytes.byteLength]) : bytes;
  };

  /**
   * node::SyncProcessRunner: spawn, feed input and drain outputs in a ppoll loop on the blocking
   * slot, kill on timeout or maxBuffer, then wait4 for the status. The timeout covers the child's
   * whole life, not only its pipes: with inherited stdio there are none.
   */
  function spawnSync(value: unknown): Record<string, unknown> {
    const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    const options = parseOptions(raw);
    const timeout = typeof raw["timeout"] === "number" && raw["timeout"] > 0 ? raw["timeout"] : 0;
    const maxBuffer =
      typeof raw["maxBuffer"] === "number" && Number.isFinite(raw["maxBuffer"]) ? raw["maxBuffer"] : Infinity;
    const killSignal = typeof raw["killSignal"] === "number" ? raw["killSignal"] : SIG.SIGTERM;
    let prepared: Prepared;
    let pid: number;
    try {
      prepared = prepare(rt, options);
      pid = launch(rt, prepared);
    } catch (error) {
      return { error: asErrno(error), status: null, signal: null, output: null, pid: 0 };
    }
    closeAll(rt, prepared.transient);

    let error = 0;
    let killed = false;
    const outputs = new Map<number, Uint8Array[]>();
    const open = new Map<number, ParentEnd>();
    const pendingInput = new Map<number, Uint8Array>();
    for (const end of prepared.parentEnds) {
      sys.fcntl(end.fd, F.F_SETFL, O.O_NONBLOCK);
      open.set(end.fd, end);
      if (end.direction === "from-child") outputs.set(end.index, []);
      else pendingInput.set(end.fd, (end.stdio.kind === "pipe" ? end.stdio.input : undefined) ?? new Uint8Array(0));
    }
    const finish = (fd: number): void => {
      open.delete(fd);
      negativeErrno(() => sys.close(fd));
    };
    /** SyncProcessRunner::Kill also closes the pipes: a grandchild may hold their other ends open for long. */
    const kill = (reason: number): void => {
      if (killed) return;
      killed = true;
      error = reason;
      negativeErrno(() => sys.kill(pid, killSignal));
      for (const fd of [...open.keys()]) finish(fd);
    };
    for (const [fd, input] of pendingInput) if (input.byteLength === 0) finish(fd);
    const deadline = timeout > 0 ? rt.host.clock.now() + timeout : Infinity;
    let buffered = 0;

    while (open.size > 0) {
      const remaining = deadline - rt.host.clock.now();
      if (remaining <= 0) {
        kill(-ERRNO.ETIMEDOUT);
        break;
      }
      const fds: Pollfd[] = [...open.values()].map((end) => ({
        fd: end.fd,
        events: end.direction === "to-child" ? POLL.POLLOUT : POLL.POLLIN,
        revents: 0
      }));
      const wait =
        remaining === Infinity
          ? null
          : { tv_sec: Math.floor(remaining / 1000), tv_nsec: Math.round((remaining % 1000) * 1e6) };
      let ready: Pollfd[];
      try {
        ready = sys.ppoll(fds, wait, null).fds;
      } catch (failure) {
        // ppoll is never restarted; a signal whose handler ran (SIGCHLD from another child) just ends this wait.
        if (failure instanceof SyscallError && failure.errno === ERRNO.EINTR) continue;
        throw failure;
      }
      for (const entry of ready) {
        const end = open.get(entry.fd);
        if (entry.revents === 0 || end === undefined) continue;
        if (end.direction === "to-child") {
          const input = pendingInput.get(end.fd) ?? new Uint8Array(0);
          try {
            const rest = input.subarray(sys.write(end.fd, input.subarray(0, READ_SIZE)));
            pendingInput.set(end.fd, rest);
            if (rest.byteLength === 0) finish(end.fd);
          } catch (failure) {
            if (!(failure instanceof SyscallError)) throw failure;
            if (failure.errno !== ERRNO.EAGAIN) finish(end.fd);
          }
          continue;
        }
        let chunk: Uint8Array;
        try {
          chunk = sys.read(end.fd, READ_SIZE);
        } catch (failure) {
          if (!(failure instanceof SyscallError)) throw failure;
          if (failure.errno !== ERRNO.EAGAIN) finish(end.fd);
          continue;
        }
        if (chunk.byteLength === 0) {
          finish(end.fd);
          continue;
        }
        outputs.get(end.index)?.push(chunk.slice());
        buffered += chunk.byteLength;
        if (buffered > maxBuffer) kill(-ERRNO.ENOBUFS);
      }
    }
    let reaped = sys.wait4(pid, killed || deadline === Infinity ? 0 : WAIT.WNOHANG);
    while (reaped.pid !== pid) {
      const remaining = deadline - rt.host.clock.now();
      if (remaining <= 0) {
        kill(-ERRNO.ETIMEDOUT);
        reaped = sys.wait4(pid, 0);
        break;
      }
      negativeErrno(() =>
        sys.ppoll([], { tv_sec: 0, tv_nsec: Math.round(Math.min(remaining, REAP_INTERVAL_MS) * 1e6) }, null)
      );
      reaped = sys.wait4(pid, WAIT.WNOHANG);
    }
    const { code, signal } = exitReport(waitStatus(reaped.wstatus ?? 0));
    const output = options.stdio.map((_slot, index) => {
      const chunks = outputs.get(index);
      if (chunks === undefined) return null;
      const joined = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
      let at = 0;
      for (const chunk of chunks) {
        joined.set(chunk, at);
        at += chunk.byteLength;
      }
      return toBuffer(joined);
    });
    return {
      pid,
      status: signal === 0 ? code : null,
      signal: signal === 0 ? null : signalName(signal),
      output,
      ...(error === 0 ? {} : { error })
    };
  }

  return {
    process_wrap: { Process, constants: { ...PROCESS_FLAGS }, getEnvPairs: envPairs },
    spawn_sync: { spawn: spawnSync }
  };
}
