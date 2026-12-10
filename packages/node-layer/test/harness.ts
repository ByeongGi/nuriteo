import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { bootKernel, shutdown, withTimeout } from "../../browser-host/test/kernel/harness.ts";
import type { Kernel } from "../../browser-host/test/kernel/harness.ts";
import { message } from "../../protocol/test/kernel-channel/harness.ts";
import type { Message } from "../../protocol/test/kernel-channel/harness.ts";

export const LIB_PATH = path.resolve(import.meta.dirname, "../dist/node-lib.json");
export const NATIVE_PATH = path.resolve(import.meta.dirname, "../native/node-native.wasm");
/** Compiled once per harness and handed to every guest worker. */
const nativeModule = new WebAssembly.Module(fs.readFileSync(NATIVE_PATH));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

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
    const plumber = new Plumber(new Worker(new URL("./plumber-worker.ts", import.meta.url), { workerData: { endpoint: opened.endpoint } }));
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
      files: Object.entries(files).map(([file, data]) => ({ path: file, data: typeof data === "string" ? encoder.encode(data) : data, mode }))
    });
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

  terminate(): Promise<number> {
    return this.#worker.terminate();
  }
}

export type GuestExit = {
  readonly code: number;
  readonly timings: { readonly libLoadMs: number; readonly bootMs: number; readonly totalMs: number };
  readonly touched: Record<string, string[]>;
  readonly missing: Record<string, string[]>;
  readonly compiled: number;
  readonly bootstrappedMs: number;
  readonly heapUsedAtBoot: number;
};

export type GuestRun = GuestExit & { readonly stdout: string; readonly stderr: string; readonly stdoutBytes: Uint8Array };

export type GuestOptions = {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly stdin?: string | Uint8Array;
  readonly timeoutMs?: number;
};

export const DEFAULT_ENV: Readonly<Record<string, string>> = { HOME: "/home/user", PATH: "/usr/local/bin:/usr/bin:/bin", USER: "user", TMPDIR: "/tmp" };

/** A guest process whose stdio descriptors are paths the harness chose. */
export class GuestProcess {
  readonly exited: Promise<GuestExit>;
  readonly started: Promise<void>;
  readonly #worker: Worker;

  constructor(kernelEndpoint: unknown, options: GuestOptions & { readonly stdio: readonly [string, string, string] }) {
    this.#worker = new Worker(new URL("./guest-worker.ts", import.meta.url), {
      workerData: {
        endpoint: kernelEndpoint,
        argv: ["/usr/local/bin/node", ...options.argv],
        env: options.env ?? DEFAULT_ENV,
        cwd: options.cwd ?? "/workspace",
        stdio: options.stdio,
        libPath: LIB_PATH,
        native: nativeModule
      }
    });
    const started = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<GuestExit>();
    let bootstrappedMs = Number.NaN;
    let heapUsedAtBoot = Number.NaN;
    this.#worker.on("message", (value: unknown) => {
      const event = message(value);
      if (event["kind"] === "bootstrapped") {
        bootstrappedMs = Number(event["ms"]);
        heapUsedAtBoot = Number(event["heapUsed"]);
      }
      if (event["kind"] === "started") started.resolve();
      if (event["kind"] === "exit") {
        started.resolve();
        const timings = message(event["timings"]);
        exited.resolve({
          code: Number(event["code"]),
          timings: { libLoadMs: Number(timings["libLoadMs"]), bootMs: Number(timings["bootMs"]), totalMs: Number(timings["totalMs"]) },
          touched: lists(event["touched"]),
          missing: lists(event["missing"]),
          compiled: Number(event["compiled"]),
          bootstrappedMs,
          heapUsedAtBoot
        });
      }
    });
    this.#worker.on("error", (error: Error) => {
      started.reject(error);
      exited.reject(error);
    });
    this.#worker.on("exit", (code) => exited.reject(new Error(`guest worker exited with ${code} before reporting an exit`)));
    this.started = started.promise;
    this.exited = exited.promise;
  }

  terminate(): Promise<number> {
    return this.#worker.terminate();
  }
}

function lists(value: unknown): Record<string, string[]> {
  return Object.fromEntries(Object.entries(message(value)).map(([key, members]) => [key, Array.isArray(members) ? members.map(String) : []]));
}

export type Session = {
  readonly kernel: Kernel;
  readonly plumber: Plumber;
  readonly plumberPid: number;
  /** Runs one guest with fresh stdio pipes and returns its output once every writer closed. */
  readonly run: (options: GuestOptions) => Promise<GuestRun>;
  readonly close: () => Promise<void>;
};

export async function openSession(): Promise<Session> {
  const kernel = await bootKernel();
  const { plumber, pid } = await Plumber.start(kernel);
  const fdPath = (fd: number): string => `/proc/${pid}/fd/${fd}`;

  async function run(options: GuestOptions): Promise<GuestRun> {
    const stdin = await plumber.pipe();
    const stdout = await plumber.pipe();
    const stderr = await plumber.pipe();
    const opened = await kernel.client.spawn();
    const guest = new GuestProcess(opened.endpoint, { ...options, stdio: [fdPath(stdin.read), fdPath(stdout.write), fdPath(stderr.write)] });
    const ms = options.timeoutMs ?? 30_000;
    try {
      await withTimeout(guest.started, ms, "guest start");
      await plumber.request({ kind: "close", fds: [stdin.read, stdout.write, stderr.write] });
      const stdinData = options.stdin === undefined ? new Uint8Array(0) : typeof options.stdin === "string" ? encoder.encode(options.stdin) : options.stdin;
      const pumped = plumber.request({ kind: "pump", input: { fd: stdin.write, data: stdinData }, outputs: [stdout.read, stderr.read] });
      const exit = await withTimeout(guest.exited, ms, `guest ${options.argv.join(" ")}`);
      const outputs = message((await withTimeout(pumped, ms, "stdio drain"))["outputs"]);
      const out = outputs[String(stdout.read)];
      const err = outputs[String(stderr.read)];
      const stdoutBytes = out instanceof Uint8Array ? out : new Uint8Array(0);
      return { ...exit, stdoutBytes, stdout: decoder.decode(stdoutBytes), stderr: err instanceof Uint8Array ? decoder.decode(err) : "" };
    } finally {
      await guest.terminate();
      await kernel.client.release(opened.task);
    }
  }

  return {
    kernel,
    plumber,
    plumberPid: pid,
    run,
    close: async () => {
      await plumber.terminate();
      await shutdown(kernel);
    }
  };
}
