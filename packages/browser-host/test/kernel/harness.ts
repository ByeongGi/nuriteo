import fs from "node:fs";
import { Worker } from "node:worker_threads";
import type { Transferable } from "node:worker_threads";

import { Inbox, message, withTimeout } from "../../../protocol/test/kernel-channel/harness.ts";
import type { Message } from "../../../protocol/test/kernel-channel/harness.ts";
import type { ChannelEndpoint, OpenedChannel, TaskId } from "../../../protocol/src/kernel-channel/index.ts";
import { KernelWorkerClient } from "../../src/kernel/kernel-worker-client.ts";
import type { RunnerConfig } from "../../src/kernel/kernel-worker-protocol.ts";

export { message, withTimeout };
export type { Message };

export const KERNEL_WASM = new URL(
  "../../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm",
  import.meta.url
);

export function kernelWasmBytes(): Uint8Array<ArrayBuffer> {
  if (!fs.existsSync(KERNEL_WASM)) throw new Error(`${KERNEL_WASM.pathname} is missing; run pnpm build:kernel-wasm`);
  return new Uint8Array(fs.readFileSync(KERNEL_WASM));
}

export type Kernel = {
  readonly client: KernelWorkerClient;
  readonly worker: Worker;
};

export type BootOptions = {
  readonly entry?: URL;
  readonly workerData?: unknown;
  readonly transferList?: readonly Transferable[];
  /** The worker entry and programs the kernel's process host runs children with. */
  readonly runner?: RunnerConfig;
  /** CPUs the kernel reports; without it the host's. */
  readonly cpuCount?: number;
};

export async function bootKernel(options: BootOptions = {}): Promise<Kernel> {
  const worker = new Worker(options.entry ?? new URL("../../src/kernel/kernel-worker.ts", import.meta.url), {
    workerData: options.workerData,
    transferList: [...(options.transferList ?? [])]
  });
  const client = new KernelWorkerClient({
    postMessage: (command, transfer) => worker.postMessage(command, (transfer ?? []) as readonly Transferable[]),
    onMessage: (listener) => worker.on("message", listener)
  });
  await client.boot(kernelWasmBytes(), {
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    ...(options.cpuCount === undefined ? {} : { cpuCount: options.cpuCount })
  });
  return { client, worker };
}

export async function shutdown(kernel: Kernel): Promise<void> {
  await kernel.client.stop();
  await kernel.worker.terminate();
}

export type GuestScript =
  | "bench"
  | "hostWalk"
  | "files"
  | "overclaim"
  | "readText"
  | "tails"
  | "writeText"
  | "pipeCreate"
  | "pipeRead"
  | "pipeWrite"
  | "epollPark"
  | "eventfdWrite"
  | "timeouts"
  | "blockedRead"
  | "parkForever"
  | "stress"
  | "load"
  | "walk";

/** A client worker running one script from guest-worker.ts against its own channel. */
export class Guest {
  readonly inbox: Inbox;
  readonly task: TaskId;

  constructor(script: GuestScript, opened: OpenedChannel, params: Message = {}) {
    this.task = opened.task;
    const endpoint: ChannelEndpoint = opened.endpoint;
    this.inbox = new Inbox(
      new Worker(new URL("./guest-worker.ts", import.meta.url), { workerData: { script, endpoint, params } })
    );
  }

  async next(kind: string, ms = 10_000): Promise<Message> {
    const reply = await withTimeout(this.inbox.next(kind), ms, `guest ${this.task} ${kind}`);
    if (reply["kind"] === "error")
      throw new Error(`guest ${this.task} failed: ${String(reply["name"])}: ${String(reply["message"])}`);
    return reply;
  }

  result(ms?: number): Promise<Message> {
    return this.next("result", ms);
  }

  post(value: Message): void {
    this.inbox.worker.postMessage(value);
  }

  terminate(): Promise<number> {
    return this.inbox.worker.terminate();
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
