import { Worker } from "node:worker_threads";

import { isTaskId } from "../../src/kernel-channel/layout.ts";
import type { ChannelEndpoint, TaskId } from "../../src/kernel-channel/index.ts";
import type { FakeHostEvent } from "./fake-kernel.ts";

export type Message = Readonly<Record<string, unknown>>;

export function isMessage(value: unknown): value is Message {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function message(value: unknown): Message {
  if (!isMessage(value)) throw new TypeError(`expected an object message, got ${String(value)}`);
  return value;
}

export function num(value: unknown, key: string): number {
  const field = message(value)[key];
  if (typeof field !== "number") throw new TypeError(`expected number at ${key}, got ${String(field)}`);
  return field;
}

export function str(value: unknown, key: string): string {
  const field = message(value)[key];
  if (typeof field !== "string") throw new TypeError(`expected string at ${key}, got ${String(field)}`);
  return field;
}

export function task(value: unknown, key: string): TaskId {
  const field = num(value, key);
  if (!isTaskId(field)) throw new TypeError(`expected task id at ${key}, got ${field}`);
  return field;
}

export function endpoint(value: unknown): ChannelEndpoint {
  const { channel, doorbell } = message(value);
  if (!(channel instanceof SharedArrayBuffer) || !(doorbell instanceof SharedArrayBuffer)) {
    throw new TypeError("expected a channel endpoint");
  }
  return { channel, doorbell };
}

export function hostEvent(value: unknown): FakeHostEvent {
  const kind = str(value, "kind");
  switch (kind) {
    case "wake":
      return { kind, value: num(value, "value") };
    case "signal":
      return { kind, task: task(value, "task"), signal: num(value, "signal") };
    case "trap":
      return { kind };
    default:
      throw new TypeError(`unknown host event ${kind}`);
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function nowMs(): number {
  return performance.timeOrigin + performance.now();
}

export class Inbox {
  readonly worker: Worker;
  readonly #queued: Message[] = [];
  readonly #waiting: { readonly kind: string; readonly resolve: (message: Message) => void }[] = [];
  #failure: Error | undefined;

  constructor(worker: Worker) {
    this.worker = worker;
    worker.on("message", (value: unknown) => this.#deliver(message(value)));
    worker.on("error", (error: Error) => {
      this.#failure = error;
      this.#deliver({ kind: "error", name: error.name, message: error.message });
    });
  }

  get failure(): Error | undefined {
    return this.#failure;
  }

  next(kind: string): Promise<Message> {
    const index = this.#queued.findIndex((queued) => queued["kind"] === kind || queued["kind"] === "error");
    const queued = index === -1 ? undefined : this.#queued.splice(index, 1)[0];
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => this.#waiting.push({ kind, resolve }));
  }

  #deliver(received: Message): void {
    const index = this.#waiting.findIndex(
      (waiting) => waiting.kind === received["kind"] || received["kind"] === "error"
    );
    const waiting = index === -1 ? undefined : this.#waiting.splice(index, 1)[0];
    if (waiting === undefined) this.#queued.push(received);
    else waiting.resolve(received);
  }
}

export type OpenedEndpoint = { readonly task: TaskId; readonly endpoint: ChannelEndpoint };

export class KernelProcess {
  readonly inbox: Inbox;

  constructor(options: { readonly spinBudget?: number } = {}) {
    this.inbox = new Inbox(new Worker(new URL("./kernel-worker.ts", import.meta.url), { workerData: options }));
  }

  async open(count: number): Promise<OpenedEndpoint[]> {
    this.inbox.worker.postMessage({ kind: "open", count });
    const reply = await this.inbox.next("opened");
    const channels = reply["channels"];
    if (!Array.isArray(channels)) throw new TypeError("opened reply without channels");
    return channels.map((opened: unknown) => ({
      task: task(opened, "task"),
      endpoint: endpoint(message(opened)["endpoint"])
    }));
  }

  async close(closing: TaskId): Promise<boolean> {
    this.inbox.worker.postMessage({ kind: "close", task: closing });
    const reply = await this.inbox.next("closed");
    return reply["existed"] === true;
  }

  host(event: FakeHostEvent): void {
    this.inbox.worker.postMessage({ kind: "host", event });
  }

  blocked(): Promise<Message> {
    return this.inbox.next("blocked");
  }

  fail(): void {
    this.inbox.worker.postMessage({ kind: "fail" });
  }

  async stop(): Promise<Message> {
    this.inbox.worker.postMessage({ kind: "stop" });
    const reply = await this.inbox.next("stopped");
    await this.inbox.worker.terminate();
    return message(reply["stats"]);
  }
}

export type ClientScript = "hammer" | "pipeRead" | "signalRead" | "parkAndSync" | "awaitDeath" | "sleep";

export class ClientProcess {
  readonly inbox: Inbox;

  constructor(script: ClientScript, channel: ChannelEndpoint, params: Message = {}) {
    this.inbox = new Inbox(
      new Worker(new URL("./client-worker.ts", import.meta.url), { workerData: { script, endpoint: channel, params } })
    );
  }

  async result(): Promise<Message> {
    const reply = await this.inbox.next("result");
    if (reply["kind"] === "error")
      throw new Error(`client failed: ${String(reply["name"])}: ${String(reply["message"])}`);
    return reply;
  }

  terminate(): Promise<number> {
    return this.inbox.worker.terminate();
  }
}
