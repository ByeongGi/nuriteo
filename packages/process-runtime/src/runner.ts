import { attachChannel, ParkClient, SyncClient, SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import type { FrameArg } from "../../protocol/src/kernel-channel/index.ts";
import type { Decode } from "../../protocol/src/kernel-channel/client-slot.ts";
import { CHANNEL_FATAL, CHANNEL_WORD } from "../../protocol/src/kernel-channel/layout.ts";
import type { Channel } from "../../protocol/src/kernel-channel/layout.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { parkSys, syncSys } from "../../protocol/src/sys/index.ts";
import type { AsyncSys, SyncInvoker, Sys } from "../../protocol/src/sys/index.ts";
import type { Launch } from "../../browser-host/src/kernel/process-host.ts";
import { RUNNER_THREAD } from "../../browser-host/src/kernel/worker-runner.ts";
import type { ProcessImage } from "../../browser-host/src/kernel/process-image.ts";
import { Signals } from "./signals.ts";

/**
 * Where errors and promise rejections that escaped the program go. By default each is reported on
 * fd 2 and ends the process with status 1; a program with its own semantics (Node's
 * `uncaughtException` and `unhandledRejection`) takes them with `trapFaults`.
 */
export type Faults = {
  readonly error: (error: unknown) => void;
  readonly unhandledRejection: (promise: Promise<unknown>, reason: unknown) => void;
  readonly rejectionHandled: (promise: Promise<unknown>) => void;
};

/** The worker's line to the host that started it: thread requests go out and thread events come back. */
export type HostLink = {
  readonly post: (message: unknown, transfer?: readonly Transferable[]) => void;
  readonly listen: (listener: (data: unknown) => void) => void;
};

/** Everything a program gets. `sys` blocks the thread; `park` holds one call open on the event loop. */
export type ProgramContext = {
  readonly sys: Sys;
  readonly park: AsyncSys;
  /** The calls without signal delivery, for a program that delivers signals itself: `sys` runs JS handlers around every call. */
  readonly raw: SyncInvoker;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly image: ProcessImage;
  /** What the host gave every runner, such as a module compiled once; parse it before use. */
  readonly shared: unknown;
  /** For a thread of the process, what its requester sent (see `RUNNER_THREAD`); undefined for a process. */
  readonly thread: unknown;
  readonly host: HostLink;
  readonly signals: Signals;
  /** Ends the process with `exit_group(code)`, or a thread with `exit(code)`; never returns. */
  readonly exit: (code: number) => never;
  /** Routes escaped errors and rejections to the program from now on. */
  readonly trapFaults: (faults: Faults) => void;
};

/**
 * Thrown by a program to end as a signal's default action would, without the signal having
 * killed it: a writer that ignores SIGPIPE and got EPIPE, or a program run inside a shell's own
 * process. The runner re-raises the signal on the process; a shell reports 128 plus it.
 */
export class Killed extends Error {
  readonly signal: number;

  constructor(signal: number) {
    super(`killed by signal ${signal}`);
    this.signal = signal;
  }
}

/** A program's entry; its result is the exit code. */
export type Program = (context: ProgramContext) => Promise<number> | number;

/** Built-in programs by the image path the kernel resolved, such as `/bin/cat`. */
export type Programs = ReadonlyMap<string, Program>;

/** The kernel's mark for a call a handler interrupted that must be submitted again. */
const ERESTARTSYS = SYSCALL_FLAGS.signal.ERESTARTSYS;
const SIG_UNBLOCK = SYSCALL_FLAGS.signal.SIG_UNBLOCK;
const NOT_FOUND = 127;
const FAILED = 1;
const STDERR = 2;
const KEEP_ALIVE_MS = 2 ** 30;

const encoder = new TextEncoder();

function restarts(error: unknown): boolean {
  return error instanceof SyscallError && error.errno === ERESTARTSYS;
}

function environment(envp: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of envp) {
    const at = entry.indexOf("=");
    if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return env;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Thrown in a process's worker once the host closed the channel of a process that exited, so the
 * stack unwinds to the event loop: Chrome ends a terminated worker at once there, but lets one still
 * inside a script run for seconds first, holding its whole heap. Code a guest's `catch` or `finally`
 * runs on the way out reaches nothing: every system call fails with `ChannelClosedError`, as for a
 * process killed in a call. The worker's error handlers discard it.
 */
export class ProcessGone extends Error {
  constructor() {
    super("the process has exited");
    this.name = "ProcessGone";
  }
}

/** Blocks until the host closes `channel`, as it does right after the kernel ends the process, then unwinds. */
function waitForClose(channel: Channel): never {
  const { words } = channel;
  const index = channel.slots.sync.stateIndex;
  for (;;) {
    // State first: a close between the two loads changes it, so the wait returns at once.
    const state = Atomics.load(words, index);
    if (Atomics.load(words, CHANNEL_WORD.fatal) !== CHANNEL_FATAL.none) throw new ProcessGone();
    Atomics.wait(words, index, state);
  }
}

/** A process attached to its channel: the signal-aware syscalls, exit, and failure reporting. */
export class Process {
  readonly sys: Sys;
  readonly park: AsyncSys;
  readonly signals: Signals;
  readonly raw: SyncInvoker;
  readonly #raw: Sys;
  readonly #name: string;
  readonly #thread: boolean;
  readonly #host: HostLink;
  readonly #channel: Channel;

  constructor(launch: Launch, host: HostLink) {
    this.#thread = launch.thread !== undefined;
    this.#host = host;
    const channel = attachChannel(launch.endpoint);
    this.#channel = channel;
    const client = new SyncClient(channel);
    const parkClient = new ParkClient(channel);
    this.raw = client;
    this.#raw = syncSys(client);
    this.#name = launch.image.argv[0] ?? launch.image.path;
    const signals = new Signals(this.#raw, channel.words);
    this.signals = signals;
    this.sys = syncSys({
      channel,
      invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): T {
        for (;;) {
          signals.deliver();
          try {
            const result = client.invoke(nr, args, decode);
            signals.deliver();
            return result;
          } catch (error) {
            signals.deliver();
            if (!restarts(error)) throw error;
          }
        }
      }
    });
    this.park = parkSys({
      channel,
      async invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): Promise<T> {
        for (;;) {
          signals.deliver();
          try {
            const result = await parkClient.invoke(nr, args, decode);
            signals.deliver();
            return result;
          } catch (error) {
            signals.deliver();
            if (!restarts(error)) throw error;
          }
        }
      }
    });
  }

  /** Runs handlers whenever the kernel raises the signal word while the thread is idle on its event loop. */
  async watchSignals(onError: (error: unknown) => void): Promise<never> {
    for (;;) {
      await this.signals.raised();
      try {
        if (this.signals.deliver() === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      } catch (error) {
        onError(error);
      }
    }
  }

  exit(code: number): never {
    try {
      if (this.#thread) {
        // The host waits for the kernel to take the exit before it closes the channel.
        this.#host.post({ kind: RUNNER_THREAD.exit, code: code & 0xff });
        this.#raw.exit(code & 0xff);
      }
      this.#raw.exit_group(code & 0xff);
    } catch {
      // The host closes the channel when the kernel ends the process; it terminates this thread next.
    }
    return waitForClose(this.#channel);
  }

  /** Ends by `signal`'s default action; exits 128 plus it should the signal be blocked. */
  die(signal: number): never {
    try {
      this.signals.reset(signal);
      this.#raw.rt_sigprocmask(SIG_UNBLOCK, 1n << BigInt(signal - 1));
      this.#raw.kill(this.#raw.getpid(), signal);
    } catch {
      // Falls through to the exit status a shell would report.
    }
    return this.exit(128 + signal);
  }

  /** Reports `error` on fd 2 and exits with status 1. */
  fail(error: unknown): never {
    this.report(describe(error));
    return this.exit(FAILED);
  }

  report(message: string): void {
    try {
      this.#raw.write(STDERR, encoder.encode(`${this.#name}: ${message}\n`));
    } catch {
      // A process without a usable fd 2 fails silently, as a C program's perror would.
    }
  }
}

/**
 * Runs `launch.image` from `programs` to its exit code. `running` is called once the channel is
 * attached, before the program starts. Never returns: the process ends with `exit_group`.
 */
export async function runProcess(
  launch: Launch,
  host: HostLink,
  programs: Programs,
  running: (process: Process) => void,
  trapFaults: (faults: Faults) => void
): Promise<never> {
  const process = new Process(launch, host);
  running(process);
  // Node lets a worker whose only work is a pending Atomics.waitAsync exit; this keeps it alive.
  setInterval(() => undefined, KEEP_ALIVE_MS);
  void process.watchSignals((error) => process.fail(error));
  // A wasm or ELF image runs from its own bytes; any other is a built-in the kernel named by path.
  const { kind } = launch.image;
  const program =
    kind === "wasm"
      ? (await import("./wasm-runner.ts")).wasmProgram
      : kind === "elf"
        ? (await import("./elf-runner.ts")).elfProgram
        : programs.get(launch.image.path);
  if (program === undefined) {
    process.report(`${launch.image.path}: no such program`);
    return process.exit(NOT_FOUND);
  }
  const context: ProgramContext = {
    sys: process.sys,
    park: process.park,
    raw: process.raw,
    argv: launch.image.argv,
    env: environment(launch.image.envp),
    image: launch.image,
    shared: launch.shared,
    thread: launch.thread,
    host,
    signals: process.signals,
    exit: (code) => process.exit(code),
    trapFaults
  };
  let code: number;
  try {
    code = await program(context);
  } catch (error) {
    if (error instanceof ProcessGone) throw error;
    if (error instanceof Killed) return process.die(error.signal);
    return process.fail(error);
  }
  return process.exit(code);
}
