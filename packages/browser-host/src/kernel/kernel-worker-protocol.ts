import { isTaskId } from "../../../protocol/src/kernel-channel/index.ts";
import type { KernelServerStats, OpenedChannel, TaskId } from "../../../protocol/src/kernel-channel/index.ts";
import type { ProcessSnapshot } from "./process-host.ts";

export type KernelWasmSource = WebAssembly.Module | ArrayBuffer | Uint8Array<ArrayBuffer>;

/** The worker module processes run in and the image paths it has programs for. */
/**
 * The worker module every process runs, the image paths it can run, and `shared`: one structured-
 * cloneable value every runner receives with its launch, such as a WebAssembly.Module compiled once.
 */
export type RunnerConfig = { readonly entry: string; readonly programs: readonly string[]; readonly shared?: unknown };

/** Messages to the kernel worker. Each but `panic` gets exactly one `reply` with its `id`. */
export type KernelCommand =
  | { readonly kind: "boot"; readonly id: number; readonly wasm: KernelWasmSource; readonly cpuCount?: number; readonly runner?: RunnerConfig }
  | { readonly kind: "spawn"; readonly id: number; readonly parent?: number }
  | { readonly kind: "thread"; readonly id: number; readonly sibling: number }
  | { readonly kind: "release"; readonly id: number; readonly task: TaskId }
  | { readonly kind: "enosys"; readonly id: number }
  | { readonly kind: "stats"; readonly id: number }
  | { readonly kind: "processes"; readonly id: number }
  | { readonly kind: "stop"; readonly id: number }
  | { readonly kind: "panic" };

/** `died` is unsolicited: the kernel trapped and every channel is now dead. */
export type KernelEvent =
  | { readonly kind: "reply"; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly kind: "reply"; readonly id: number; readonly ok: false; readonly message: string }
  | { readonly kind: "died"; readonly message: string };

type Fields = Readonly<Record<string, unknown>>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fields(value: unknown): Fields {
  if (!isFields(value)) throw new TypeError("kernel worker message must be an object");
  return value;
}

function integer(record: Fields, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value)) throw new TypeError(`kernel worker message needs integer ${key}`);
  return value;
}

function optionalInteger(record: Fields, key: string): number | undefined {
  return record[key] === undefined ? undefined : integer(record, key);
}

function wasmSource(value: unknown): KernelWasmSource {
  if (value instanceof WebAssembly.Module || value instanceof ArrayBuffer) return value;
  if (value instanceof Uint8Array && value.buffer instanceof ArrayBuffer) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError("boot needs a WebAssembly.Module or the module bytes");
}

export function parseCommand(value: unknown): KernelCommand {
  const record = fields(value);
  const kind = record["kind"];
  switch (kind) {
    case "boot": {
      const cpuCount = optionalInteger(record, "cpuCount");
      const runner = record["runner"] === undefined ? undefined : runnerConfig(record["runner"]);
      return {
        kind,
        id: integer(record, "id"),
        wasm: wasmSource(record["wasm"]),
        ...(cpuCount === undefined ? {} : { cpuCount }),
        ...(runner === undefined ? {} : { runner })
      };
    }
    case "spawn": {
      const parent = optionalInteger(record, "parent");
      return parent === undefined ? { kind, id: integer(record, "id") } : { kind, id: integer(record, "id"), parent };
    }
    case "thread":
      return { kind, id: integer(record, "id"), sibling: integer(record, "sibling") };
    case "release": {
      const task = integer(record, "task");
      if (!isTaskId(task)) throw new TypeError(`release needs a task id, got ${task}`);
      return { kind, id: integer(record, "id"), task };
    }
    case "enosys":
    case "stats":
    case "processes":
    case "stop":
      return { kind, id: integer(record, "id") };
    case "panic":
      return { kind };
    default:
      throw new TypeError(`unknown kernel command ${String(kind)}`);
  }
}

function runnerConfig(value: unknown): RunnerConfig {
  const record = fields(value);
  const { entry, programs } = record;
  if (typeof entry !== "string") throw new TypeError("runner needs an entry module URL");
  if (!Array.isArray(programs) || !programs.every((path) => typeof path === "string")) throw new TypeError("runner programs must be paths");
  return { entry, programs };
}

export function parseSnapshot(value: unknown): ProcessSnapshot {
  const record = fields(value);
  const { processes } = record;
  if (!Array.isArray(processes)) throw new TypeError("process snapshot needs a process list");
  return {
    channels: integer(record, "channels"),
    runners: integer(record, "runners"),
    processes: processes.map((entry: unknown) => {
      const process = fields(entry);
      const { tasks } = process;
      if (!Array.isArray(tasks) || !tasks.every((task) => typeof task === "number")) throw new TypeError("process tasks must be numbers");
      return { pid: integer(process, "pid"), tasks, runner: process["runner"] === true };
    })
  };
}

export function parseEvent(value: unknown): KernelEvent {
  const record = fields(value);
  if (record["kind"] === "died") return { kind: "died", message: String(record["message"]) };
  if (record["kind"] !== "reply") throw new TypeError(`unknown kernel event ${String(record["kind"])}`);
  const id = integer(record, "id");
  return record["ok"] === true ? { kind: "reply", id, ok: true, value: record["value"] } : { kind: "reply", id, ok: false, message: String(record["message"]) };
}

export function parseOpened(value: unknown): OpenedChannel {
  const record = fields(value);
  const task = integer(record, "task");
  const endpoint = fields(record["endpoint"]);
  const { channel, doorbell } = endpoint;
  if (!(channel instanceof SharedArrayBuffer) || !(doorbell instanceof SharedArrayBuffer)) throw new TypeError("opened channel needs two SharedArrayBuffers");
  if (!isTaskId(task)) throw new TypeError(`opened channel has invalid task ${task}`);
  return { task, endpoint: { channel, doorbell } };
}

export function parseStats(value: unknown): KernelServerStats {
  const record = fields(value);
  return { calls: integer(record, "calls"), parks: integer(record, "parks"), spinHits: integer(record, "spinHits"), yields: integer(record, "yields") };
}

export function parseCounts(value: unknown): Map<number, number> {
  if (!Array.isArray(value)) throw new TypeError("enosys counts must be an array");
  const counts = new Map<number, number>();
  for (const entry of value) {
    if (!Array.isArray(entry) || typeof entry[0] !== "number" || typeof entry[1] !== "number") throw new TypeError("enosys count entries are [number, count] pairs");
    counts.set(entry[0], entry[1]);
  }
  return counts;
}
