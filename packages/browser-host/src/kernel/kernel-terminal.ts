/**
 * An interactive shell on a kernel PTY, driven from the thread that owns the kernel client the
 * way a terminal emulator drives a real one: keystrokes go to the master, output comes back from
 * it, a resize is `TIOCSWINSZ` (the kernel sends `SIGWINCH`), and closing the master hangs up.
 * The line discipline turns ^C and ^Z into signals for the foreground group.
 */
import { AsyncClient, attachChannel } from "../../../protocol/src/kernel-channel/index.ts";
import type { TaskId } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys, waitStatus, Winsize } from "../../../protocol/src/sys/index.ts";
import type { AsyncSys, WaitStatus } from "../../../protocol/src/sys/index.ts";
import type { KernelWorkerClient } from "./kernel-worker-client.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const SH_PATH = "/bin/sh";
const READ_CHUNK = 65536;

export type TerminalSize = { readonly cols: number; readonly rows: number };

export type TerminalOptions = TerminalSize & {
  readonly cwd: string;
  /** `NAME=value` entries for the shell's environment. */
  readonly env: readonly string[];
};

function winsize({ cols, rows }: TerminalSize): Uint8Array {
  return Winsize.encode({ ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 });
}

async function channel(client: KernelWorkerClient, sibling: TaskId): Promise<AsyncSys> {
  return asyncSys(new AsyncClient(attachChannel((await client.thread(sibling)).endpoint)));
}

export class KernelTerminal {
  /** How the shell ended: the user typed `exit`, or the terminal hung it up. */
  readonly exited: Promise<WaitStatus>;
  readonly #client: KernelWorkerClient;
  readonly #host: TaskId;
  readonly #sys: AsyncSys;
  readonly #master: number;
  readonly #listeners = new Set<(bytes: Uint8Array) => void>();
  readonly #encoder = new TextEncoder();
  /** Writes and ioctls in the order the user made them; a write may wait while the PTY's input queue is full. */
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;

  private constructor(
    client: KernelWorkerClient,
    host: TaskId,
    sys: AsyncSys,
    master: number,
    exited: Promise<WaitStatus>
  ) {
    this.#client = client;
    this.#host = host;
    this.#sys = sys;
    this.#master = master;
    this.exited = exited;
  }

  /**
   * A host process opens the PTY master and starts `sh -i` on the slave as a session leader, which
   * takes the slave as its controlling terminal. The host process has three channels: one for
   * writes and ioctls, one blocked in `read` on the master, one blocked in `wait4` for the shell.
   */
  static async open(client: KernelWorkerClient, options: TerminalOptions): Promise<KernelTerminal> {
    const opened = await client.spawn();
    const sys = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
    try {
      for (let fd = 0; fd < 3; fd += 1) await sys.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);
      const master = await sys.openat(AT.AT_FDCWD, "/dev/ptmx", O.O_RDWR | O.O_NOCTTY | O.O_CLOEXEC, 0);
      await sys.ioctl(master, "TIOCSPTLCK", new Uint8Array(4));
      const slave = `/dev/pts/${new DataView((await sys.ioctl(master, "TIOCGPTN")).buffer).getInt32(0, true)}`;
      await sys.ioctl(master, "TIOCSWINSZ", winsize(options));
      const [reader, waiter] = await Promise.all([channel(client, opened.task), channel(client, opened.task)]);
      const pid = await sys.nuriteo_spawn(AT.AT_FDCWD, SH_PATH, {
        argv: ["sh", "-i"],
        envp: [...options.env],
        setsid: true,
        actions: [
          { kind: "open", fd: 0, path: slave, flags: O.O_RDWR, mode: 0 },
          { kind: "dup2", from: 0, to: 1 },
          { kind: "dup2", from: 0, to: 2 },
          { kind: "chdir", path: options.cwd }
        ]
      });
      const exited = waiter.wait4(pid, 0).then((result) => waitStatus(result.wstatus ?? 0));
      const terminal = new KernelTerminal(client, opened.task, sys, master, exited);
      void terminal.#pump(reader);
      return terminal;
    } catch (error) {
      await client.release(opened.task).catch(() => false);
      throw error;
    }
  }

  /** Output bytes as the shell and its jobs write them; the listener owns each array. */
  onOutput(listener: (bytes: Uint8Array) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Keystrokes and pastes, as the terminal emulator encodes them. */
  input(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? this.#encoder.encode(data) : data;
    this.#then(async () => {
      for (let done = 0; done < bytes.byteLength;) done += await this.#sys.write(this.#master, bytes.subarray(done));
    });
  }

  resize(size: TerminalSize): void {
    this.#then(() => this.#sys.ioctl(this.#master, "TIOCSWINSZ", winsize(size)));
  }

  /** Hangs up: the shell gets SIGHUP and hangs up its jobs; resolves once the host process is released. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#queue.catch(() => undefined);
    await this.#sys.close(this.#master).catch(() => undefined);
    await this.exited.catch(() => undefined);
    await this.#client.release(this.#host).catch(() => false);
  }

  #then(step: () => Promise<unknown>): void {
    if (this.#closed) return;
    this.#queue = this.#queue.then(step).catch(() => undefined);
  }

  /** Reads until the master reports EOF or EIO, which it does once no process holds the slave. */
  async #pump(reader: AsyncSys): Promise<void> {
    try {
      for (;;) {
        const chunk = await reader.read(this.#master, READ_CHUNK);
        if (chunk.byteLength === 0) return;
        // The reply may be a view of the channel's shared memory, which the next call reuses.
        const owned = chunk.slice();
        for (const listener of this.#listeners) listener(owned);
      }
    } catch {
      // EIO after the shell and every job that held the slave are gone.
    }
  }
}
