import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { bootKernel, shutdown, withTimeout } from "../../browser-host/test/kernel/harness.ts";
import type { Kernel } from "../../browser-host/test/kernel/harness.ts";
import { AsyncClient, attachChannel } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { asyncSys, waitStatus } from "../../protocol/src/sys/index.ts";
import type { AsyncSys, WaitStatus } from "../../protocol/src/sys/index.ts";
import { message } from "../../protocol/test/kernel-channel/harness.ts";
import type { Message } from "../../protocol/test/kernel-channel/harness.ts";
import { NODE_PATH } from "../../process-runtime/src/index.ts";
import { TEST_WARM } from "../../process-runtime/test/harness.ts";
import { REPORT_ENV } from "../src/program.ts";
import type { NodeLayerReport } from "../src/program.ts";
import { PROGRAM_PATHS } from "./programs.ts";

/** The process worker module; RUNNER_ENTRY (a file URL) swaps in another, such as a bundle. */
export const RUNNER_ENTRY = new URL(process.env["RUNNER_ENTRY"] ?? "./process-worker.ts", import.meta.url);
const { signal: SIG } = SYSCALL_FLAGS;
export const NATIVE_PATH = path.resolve(import.meta.dirname, "../native/node-native.wasm");
/** Compiled once per harness and handed to every process worker through the runner's shared data. */
export const nativeModule = new WebAssembly.Module(fs.readFileSync(NATIVE_PATH));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type SpawnRequest = {
  readonly path: string;
  readonly argv: readonly string[];
  readonly envp: readonly string[];
  readonly actions: readonly Message[];
};

/** Requests to the harness's own kernel process, answered in order. */
export class Plumber {
  readonly #worker: Worker;
  readonly #waiting = new Map<number, { resolve: (reply: Message) => void; reject: (error: Error) => void }>();
  #next = 1;

  private constructor(worker: Worker) {
    this.#worker = worker;
    worker.on("message", (value: unknown) => {
      const reply = message(value);
      const waiter = this.#waiting.get(Number(reply["id"]));
      if (waiter === undefined) return;
      this.#waiting.delete(Number(reply["id"]));
      if (typeof reply["error"] === "string") waiter.reject(new Error(`plumber: ${reply["error"]}`));
      else waiter.resolve(reply);
    });
  }

  static async start(kernel: Kernel): Promise<{ plumber: Plumber; pid: number }> {
    const opened = await kernel.client.spawn();
    const plumber = new Plumber(
      new Worker(new URL("./plumber-worker.ts", import.meta.url), { workerData: { endpoint: opened.endpoint } })
    );
    const reply = await plumber.request({ kind: "pid" });
    return { plumber, pid: Number(reply["pid"]) };
  }

  request(body: Message): Promise<Message> {
    const id = this.#next;
    this.#next += 1;
    const reply = Promise.withResolvers<Message>();
    this.#waiting.set(id, reply);
    this.#worker.postMessage({ ...body, id });
    return reply.promise;
  }

  async writeFiles(files: Readonly<Record<string, string | Uint8Array>>, mode = 0o644): Promise<void> {
    await this.request({
      kind: "write",
      files: Object.entries(files).map(([file, data]) => ({
        path: file,
        data: typeof data === "string" ? encoder.encode(data) : data,
        mode
      }))
    });
  }

  /** Creates each directory and its parents. */
  async mkdir(paths: readonly string[]): Promise<void> {
    await this.request({ kind: "mkdir", paths: [...paths] });
  }

  async readFile(file: string): Promise<Uint8Array> {
    const data = (await this.request({ kind: "read", path: file }))["data"];
    if (!(data instanceof Uint8Array)) throw new Error(`no data for ${file}`);
    return data;
  }

  async pipe(): Promise<{ read: number; write: number }> {
    const reply = await this.request({ kind: "pipe" });
    return { read: Number(reply["read"]), write: Number(reply["write"]) };
  }

  async spawn(request: SpawnRequest): Promise<number> {
    return Number((await this.request({ kind: "spawn", ...request }))["pid"]);
  }

  /** Blocks the plumber in `wait4(pid, 0)` until the child ends. */
  async wait(pid: number): Promise<WaitStatus> {
    return waitStatus(Number((await this.request({ kind: "wait", pid }))["wstatus"]));
  }

  terminate(): Promise<number> {
    return this.#worker.terminate();
  }
}

export type GuestExit = {
  readonly code: number;
  readonly status: WaitStatus;
  readonly timings: NodeLayerReport["timings"];
  readonly touched: Record<string, string[]>;
  readonly missing: Record<string, string[]>;
  readonly compiled: number;
  /** From the program's start (lib load included) to the end of bootstrap. */
  readonly bootstrappedMs: number;
  readonly heapUsedAtBoot: number;
};

export type GuestRun = GuestExit & {
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: Uint8Array;
};

export type GuestOptions = {
  /** Node's arguments: options, then the script or `-e` code, then its arguments. */
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly stdin?: string | Uint8Array;
  readonly timeoutMs?: number;
};

export const DEFAULT_ENV: Readonly<Record<string, string>> = {
  HOME: "/home/user",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  USER: "user",
  TMPDIR: "/tmp"
};

export type Session = {
  readonly kernel: Kernel;
  readonly plumber: Plumber;
  readonly plumberPid: number;
  /** A process this thread drives, for signals sent from outside the guest's tree. */
  readonly control: AsyncSys;
  /** Runs `node <argv>` as a child of the plumber with fresh stdio pipes and returns its output once it was reaped. */
  readonly run: (options: GuestOptions) => Promise<GuestRun>;
  readonly close: () => Promise<void>;
};

function exitCode(status: WaitStatus): number {
  if (status.kind === "exited") return status.code;
  if (status.kind === "signaled") return 128 + status.signal;
  return -1;
}

function parseReport(bytes: Uint8Array | undefined): NodeLayerReport | undefined {
  if (bytes === undefined || bytes.byteLength === 0) return undefined;
  return JSON.parse(decoder.decode(bytes)) as NodeLayerReport;
}

/** `cpuCount`: the CPUs the kernel reports; without it the host's. */
export async function openSession(options: { readonly cpuCount?: number } = {}): Promise<Session> {
  const kernel = await bootKernel({
    runner: {
      entry: RUNNER_ENTRY.href,
      programs: [...PROGRAM_PATHS],
      shared: { native: nativeModule },
      warm: TEST_WARM
    },
    ...options
  });
  const { plumber, pid } = await Plumber.start(kernel);
  const control = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
  let runs = 0;

  async function run(options: GuestOptions): Promise<GuestRun> {
    const stdin = await plumber.pipe();
    const stdout = await plumber.pipe();
    const stderr = await plumber.pipe();
    runs += 1;
    const reportPath = `/tmp/node-layer-report-${runs}.json`;
    const env = { ...(options.env ?? DEFAULT_ENV), [REPORT_ENV]: reportPath };
    const child = await plumber.spawn({
      path: NODE_PATH,
      argv: ["node", ...options.argv],
      envp: Object.entries(env).map(([key, value]) => `${key}=${value}`),
      actions: [
        { kind: "dup2", from: stdin.read, to: 0 },
        { kind: "dup2", from: stdout.write, to: 1 },
        { kind: "dup2", from: stderr.write, to: 2 },
        { kind: "chdir", path: options.cwd ?? "/workspace" }
      ]
    });
    await plumber.request({ kind: "close", fds: [stdin.read, stdout.write, stderr.write] });
    const stdinData =
      options.stdin === undefined
        ? new Uint8Array(0)
        : typeof options.stdin === "string"
          ? encoder.encode(options.stdin)
          : options.stdin;
    const ms = options.timeoutMs ?? 30_000;
    const finished = (async () => {
      const outputs = message(
        (
          await plumber.request({
            kind: "pump",
            input: { fd: stdin.write, data: stdinData },
            outputs: [stdout.read, stderr.read]
          })
        )["outputs"]
      );
      const status = await plumber.wait(child);
      return { outputs, status };
    })();
    let ended;
    try {
      ended = await withTimeout(finished, ms, `guest node ${options.argv.join(" ")}`);
    } catch (error) {
      await control.kill(child, SIG.SIGKILL).catch(() => undefined);
      await finished.catch(() => undefined);
      throw error;
    }
    const report = parseReport(await plumber.readFile(reportPath).catch(() => undefined));
    await plumber.request({ kind: "unlink", path: reportPath });
    const out = ended.outputs[String(stdout.read)];
    const err = ended.outputs[String(stderr.read)];
    const stdoutBytes = out instanceof Uint8Array ? out : new Uint8Array(0);
    const timings = report?.timings ?? { libLoadMs: Number.NaN, bootMs: Number.NaN, totalMs: Number.NaN };
    return {
      code: exitCode(ended.status),
      status: ended.status,
      timings,
      touched: report?.touched ?? {},
      missing: report?.missing ?? {},
      compiled: report?.compiled ?? 0,
      bootstrappedMs: timings.libLoadMs + timings.bootMs,
      heapUsedAtBoot: report?.heapUsedAtBoot ?? Number.NaN,
      stdoutBytes,
      stdout: decoder.decode(stdoutBytes),
      stderr: err instanceof Uint8Array ? decoder.decode(err) : ""
    };
  }

  return {
    kernel,
    plumber,
    plumberPid: pid,
    control,
    run,
    close: async () => {
      await plumber.terminate();
      await shutdown(kernel);
    }
  };
}
