import fs from "node:fs";
import { Worker } from "node:worker_threads";

import { AsyncClient, attachChannel } from "../../protocol/src/kernel-channel/index.ts";
import type { TaskId } from "../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { asyncSys, waitStatus } from "../../protocol/src/sys/index.ts";
import type { AsyncSys, SpawnAction, WaitStatus } from "../../protocol/src/sys/index.ts";
import { KernelWorkerClient } from "../../browser-host/src/kernel/kernel-worker-client.ts";
import type { NetworkConfig, StorageConfig } from "../../browser-host/src/kernel/kernel-worker-protocol.ts";
import { withTimeout } from "../../protocol/test/kernel-channel/harness.ts";
import { BIN, PROGRAMS } from "./programs.ts";

export { BIN, withTimeout };

const { at: AT, open: O } = SYSCALL_FLAGS;
const KERNEL_WASM = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
export const PROCESS_WORKER = new URL("./process-worker.ts", import.meta.url);
export const BROKEN_WORKER = new URL("./broken-worker.ts", import.meta.url);

/**
 * A booted kernel whose children run in workers, and a shell: a process the test drives from
 * this thread, with /dev/null on fds 0 to 2 as a terminal shell has its terminal there. `shell` and `reader` are two channels of it (main task and a thread), so a read
 * that blocks on `reader` never holds up `shell`.
 */
export type Machine = {
  readonly client: KernelWorkerClient;
  readonly worker: Worker;
  readonly shell: AsyncSys;
  readonly reader: AsyncSys;
  readonly shellPid: TaskId;
};

/** A process this thread drives, with a second channel (a thread of it) for calls that block. */
export type HostProcess = { readonly pid: TaskId; readonly sys: AsyncSys; readonly reader: AsyncSys };

export async function hostProcess(
  client: KernelWorkerClient,
  options: { readonly root?: boolean } = {}
): Promise<HostProcess> {
  const opened = await client.spawn(undefined, options);
  const sys = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
  const reader = asyncSys(new AsyncClient(attachChannel((await client.thread(opened.task)).endpoint)));
  return { pid: opened.task, sys, reader };
}

/** Workers kept loaded per test machine: a Node worker spends about 60 ms loading the runner's modules. */
export const TEST_WARM = 4;

/** Boots a kernel whose runner is `entry`, with a placeholder at each of `programs`; every runner gets `shared`, and `warm` workers wait loaded. */
export async function bootMachine(
  entry: URL = PROCESS_WORKER,
  programs: readonly string[] = [...PROGRAMS.keys()],
  shared?: unknown,
  warm = TEST_WARM,
  more: { readonly network?: NetworkConfig; readonly storage?: StorageConfig } = {}
): Promise<Machine> {
  if (!fs.existsSync(KERNEL_WASM)) throw new Error(`${KERNEL_WASM.pathname} is missing; run pnpm build:kernel-wasm`);
  const worker = new Worker(new URL("../../browser-host/src/kernel/kernel-worker.ts", import.meta.url));
  const client = new KernelWorkerClient({
    postMessage: (command, transfer) => worker.postMessage(command, transfer as Parameters<Worker["postMessage"]>[1]),
    onMessage: (listener) => worker.on("message", listener)
  });
  await client.boot(new Uint8Array(fs.readFileSync(KERNEL_WASM)), {
    runner: { entry: entry.href, programs, shared, warm },
    ...more
  });
  const { pid, sys: shell, reader } = await hostProcess(client);
  for (const fd of [0, 1, 2]) {
    if ((await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0)) !== fd)
      throw new Error(`the shell's /dev/null landed off fd ${fd}`);
  }
  return { client, worker, shell, reader, shellPid: pid };
}

/** The machine with a second shell that runs as root, and so does what it spawns. */
export async function asRoot(machine: Machine): Promise<Machine> {
  const { pid, sys: shell, reader } = await hostProcess(machine.client, { root: true });
  for (const fd of [0, 1, 2]) {
    if ((await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0)) !== fd)
      throw new Error(`the root shell's /dev/null landed off fd ${fd}`);
  }
  return { ...machine, shell, reader, shellPid: pid };
}

/** One entry of a root file system: what to make at `path`, which starts at the root without a slash. */
export type RootEntry =
  | { readonly kind: "dir"; readonly path: string; readonly mode: number }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly mode: number;
      readonly bytes: Uint8Array;
      /** Its attribute `security.capability`. */
      readonly capability?: Uint8Array;
    }
  | { readonly kind: "symlink"; readonly path: string; readonly target: string }
  | { readonly kind: "link"; readonly path: string; readonly target: string };

const errnoOf = (error: unknown): number | undefined => (error as { errno?: number }).errno;

/**
 * Makes each entry at `/` as `shell`, which must be root. A directory that is there stays; any
 * other name that is taken gives way to the entry: a distribution's file replaces a built-in one.
 */
export async function installRoot(shell: AsyncSys, entries: readonly RootEntry[]): Promise<void> {
  const replacing = async (path: string, make: () => Promise<unknown>): Promise<void> => {
    try {
      await make();
    } catch (error) {
      if (errnoOf(error) !== ERRNO.EEXIST) throw error;
      // An empty directory gives way too: a distribution whose `/bin` is a link into `/usr`.
      await shell.unlinkat(AT.AT_FDCWD, path, 0).catch((failed: unknown) => {
        if (errnoOf(failed) !== ERRNO.EISDIR) throw failed;
        return shell.unlinkat(AT.AT_FDCWD, path, AT.AT_REMOVEDIR);
      });
      await make();
    }
  };
  for (const entry of entries) {
    const path = `/${entry.path}`;
    if (entry.kind === "dir") {
      await shell.mkdirat(AT.AT_FDCWD, path, entry.mode).catch((error: unknown) => {
        if (errnoOf(error) !== ERRNO.EEXIST) throw error;
      });
    } else if (entry.kind === "symlink") {
      await replacing(path, () => shell.symlinkat(entry.target, AT.AT_FDCWD, path));
    } else if (entry.kind === "link") {
      await replacing(path, () => shell.linkat(AT.AT_FDCWD, `/${entry.target}`, AT.AT_FDCWD, path, 0));
    } else {
      let fd = -1;
      await replacing(path, async () => {
        fd = await shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_CLOEXEC, entry.mode);
      });
      for (let rest = entry.bytes; rest.byteLength > 0;)
        rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
      // The mode as the package has it, whatever the umask took from it.
      await shell.fchmod(fd, entry.mode);
      if (entry.capability) await shell.fsetxattr(fd, "security.capability", entry.capability, 0);
      await shell.close(fd);
    }
  }
}

/** Title of `/proc/unsupported` where a failure shows it. */
const ASKED = "/proc/unsupported, what programs asked for that the kernel does not have:";

/**
 * What `/proc/unsupported` holds, of processes that are gone too. It is read on the shell's own
 * channel: after a timeout `reader` still waits for what never came.
 */
async function unsupportedLog({ shell }: Machine): Promise<string> {
  // A kernel that no longer answers has nothing to say; the failure itself is what is reported.
  const log = (async () => {
    const fd = await shell.openat(AT.AT_FDCWD, "/proc/unsupported", O.O_RDONLY | O.O_CLOEXEC, 0);
    // A decoder of its own: the shared one may be in the middle of what a program printed.
    const [own, chunks] = [new TextDecoder(), [] as string[]];
    for (let chunk = await shell.read(fd, 65_536); chunk.byteLength > 0; chunk = await shell.read(fd, 65_536))
      chunks.push(own.decode(chunk, { stream: true }));
    await shell.close(fd);
    return chunks.join("") + own.decode();
  })().catch(() => "");
  return Promise.race([log, new Promise<string>((resolve) => setTimeout(resolve, 2_000, "").unref())]);
}

/** Machines whose failure has been explained: what they logged is in its message. */
const explained = new WeakSet<KernelWorkerClient>();

/**
 * The error to throw for `failure`, a failed expectation or a timeout of a test on `machine`: it
 * also says what programs asked for that the kernel does not have, the first place to look. With
 * nothing of the kind it is `failure` as it was.
 */
export async function explain(machine: Machine, failure: unknown): Promise<unknown> {
  const log = await unsupportedLog(machine);
  if (log === "") return failure;
  explained.add(machine.client);
  const message = failure instanceof Error ? failure.message : String(failure);
  return new Error(`${message}\n\n${ASKED}\n${log}`, { cause: failure });
}

/** What the machines shut down had logged, for a test that does not `explain` its failure. */
let unsupported = "";
process.on("exit", (code) => {
  if (code !== 0 && unsupported !== "") console.error(`\n${ASKED}\n${unsupported}`);
});

/** Stops the machine. What `/proc/unsupported` holds is kept, and printed if the test fails. */
export async function shutdown(machine: Machine): Promise<void> {
  if (!explained.has(machine.client)) unsupported += await unsupportedLog(machine);
  await machine.client.stop();
  await machine.worker.terminate();
}

const decoder = new TextDecoder();

/** Reads `fd` on the reader channel until EOF. */
export async function drain(machine: Machine, fd: number): Promise<string> {
  let text = "";
  const { reader } = machine;
  for (let chunk = await reader.read(fd, 65_536); chunk.byteLength > 0; chunk = await reader.read(fd, 65_536)) {
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** Lines from `fd`, read with `reader` as they come. */
export class Lines {
  readonly #reader: AsyncSys;
  readonly #fd: number;
  #buffer = "";

  constructor(reader: AsyncSys, fd: number) {
    this.#reader = reader;
    this.#fd = fd;
  }

  /** Text up to and including the first occurrence of `marker`. */
  async until(marker: string, ms = 5_000): Promise<string> {
    return withTimeout(
      this.#until(marker),
      ms,
      `waiting for ${JSON.stringify(marker)} after ${JSON.stringify(this.#buffer)}`
    );
  }

  async next(ms?: number): Promise<string> {
    return (await this.until("\n", ms)).replace(/\r?\n$/, "");
  }

  async #until(marker: string): Promise<string> {
    for (;;) {
      const at = this.#buffer.indexOf(marker);
      if (at >= 0) {
        const found = this.#buffer.slice(0, at + marker.length);
        this.#buffer = this.#buffer.slice(at + marker.length);
        return found;
      }
      const chunk = await this.#reader.read(this.#fd, 4096);
      if (chunk.byteLength === 0)
        throw new Error(`EOF before ${JSON.stringify(marker)}; got ${JSON.stringify(this.#buffer)}`);
      this.#buffer += decoder.decode(chunk);
    }
  }
}

export type Spawned = {
  readonly pid: number;
  readonly stdin: number | undefined;
  readonly stdout: Lines;
  readonly stdoutFd: number;
};

export type SpawnOptions = {
  readonly env?: readonly string[];
  readonly stdin?: boolean;
  readonly actions?: readonly SpawnAction[];
  readonly path?: string;
};

/** Spawns `argv[0]` from BIN with its stdout (and stderr) on a pipe and, optionally, its stdin on another. */
export async function spawn(machine: Machine, argv: readonly string[], options: SpawnOptions = {}): Promise<Spawned> {
  const { shell } = machine;
  const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
  const input = options.stdin === true ? await shell.pipe2(O.O_CLOEXEC) : undefined;
  const actions: SpawnAction[] = [
    { kind: "dup2", from: outWrite, to: 1 },
    { kind: "dup2", from: outWrite, to: 2 }
  ];
  if (input !== undefined) actions.push({ kind: "dup2", from: input[0], to: 0 });
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, options.path ?? `${BIN}/${argv[0] ?? ""}`, {
    argv,
    envp: options.env ?? [],
    actions: [...actions, ...(options.actions ?? [])]
  });
  await shell.close(outWrite);
  if (input !== undefined) await shell.close(input[0]);
  return { pid, stdin: input?.[1], stdout: new Lines(machine.reader, outRead), stdoutFd: outRead };
}

/** `wait4(pid, options)` on a blocking channel of the parent, decoded. */
export async function wait(parent: { readonly reader: AsyncSys }, pid: number, options = 0): Promise<WaitStatus> {
  const reaped = await withTimeout(parent.reader.wait4(pid, options), 10_000, `wait4 ${pid}`);
  if (reaped.pid !== pid || reaped.wstatus === null) throw new Error(`wait4 ${pid} returned ${reaped.pid}`);
  return waitStatus(reaped.wstatus);
}

/** Numeric entries of `/proc`: every process the kernel still has, zombies included. */
export async function procPids(machine: Machine): Promise<number[]> {
  const dir = await machine.shell.openat(AT.AT_FDCWD, "/proc", O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  try {
    const entries = await machine.shell.getdents64(dir, 65_536);
    return entries
      .map((entry) => Number(entry.d_name))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
      .sort((a, b) => a - b);
  } finally {
    await machine.shell.close(dir);
  }
}

/** Open descriptors of the shell, from `/proc/self/fd`. */
export async function shellFds(machine: Machine): Promise<number[]> {
  const dir = await machine.shell.openat(AT.AT_FDCWD, "/proc/self/fd", O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  try {
    const entries = await machine.shell.getdents64(dir, 65_536);
    return entries
      .map((entry) => Number(entry.d_name))
      .filter((fd) => Number.isInteger(fd) && fd !== dir)
      .sort((a, b) => a - b);
  } finally {
    await machine.shell.close(dir);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
