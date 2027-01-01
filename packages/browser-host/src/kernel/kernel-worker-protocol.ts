import { isTaskId } from "../../../protocol/src/kernel-channel/index.ts";
import type { KernelServerStats, OpenedChannel, TaskId } from "../../../protocol/src/kernel-channel/index.ts";
import type { InotifyEvent, SockAddr } from "../../../protocol/src/sys/socket.ts";
import type { DeviceTimings } from "../storage-opfs/device.ts";
import type { BootFailure, PortEvent } from "./kernel-module.ts";
import { DEFAULT_POLICY } from "../net/relay-policy.ts";
import type { AllowEntry, RelayPolicy } from "../net/relay-policy.ts";
import type { RelayEvent } from "../net/fetch-relay.ts";
import type { ProcessSnapshot } from "./process-host.ts";

export type KernelWasmSource = WebAssembly.Module | ArrayBuffer | Uint8Array<ArrayBuffer>;

/**
 * The worker module processes run in and the image paths it has programs for; boot installs a
 * placeholder at each. `shared` is one structured-cloneable value every runner receives with its
 * launch, such as a WebAssembly.Module compiled once.
 */
export type RunnerConfig = {
  readonly entry: string;
  readonly programs: readonly string[];
  readonly shared?: unknown;
  /** Workers kept loaded ahead of demand, each for one process or thread; see worker-runner.ts. */
  readonly warm?: number;
};

/**
 * Where `/` persists: the OPFS store of `project`, which one worker at a time may hold (browsers);
 * store files in a host directory (Node); or a memory device that ends with the worker.
 */
export type StorageConfig =
  | { readonly kind: "opfs"; readonly project: string }
  | { readonly kind: "directory"; readonly path: string }
  | { readonly kind: "memory" };

/**
 * The outbound relays (design 9.1): guest connections outside the kernel become browser `fetch`es
 * under `policy`, or go through the network gateway when there is one. `native` is node-native.wasm, whose llhttp reads the guest's requests. Without
 * a network config, outbound connects fail with ENETUNREACH.
 */
export type NetworkConfig = {
  /** Without it the gateway is the only way out. */
  readonly native?: WebAssembly.Module;
  readonly policy?: Partial<RelayPolicy>;
  /** A port to the shared package cache (net/package-cache.ts), transferred with `boot`; registry tarballs come from it. */
  readonly packageCache?: MessagePort;
  /**
   * A port to a network gateway (net/gateway-wire.ts), transferred with `boot`: it carries the
   * guest's TCP connections, UDP datagrams and name lookups to real addresses.
   */
  readonly gateway?: MessagePort;
};

/** Messages to the kernel worker. Each but `panic` gets exactly one `reply` with its `id`. */
export type KernelCommand =
  | {
      readonly kind: "boot";
      readonly id: number;
      readonly wasm: KernelWasmSource;
      readonly cpuCount?: number;
      readonly runner?: RunnerConfig;
      readonly storage?: StorageConfig;
      readonly network?: NetworkConfig;
    }
  | { readonly kind: "sync"; readonly id: number }
  | { readonly kind: "storage"; readonly id: number }
  | { readonly kind: "spawn"; readonly id: number; readonly parent?: number; readonly root?: boolean }
  | { readonly kind: "thread"; readonly id: number; readonly sibling: number }
  | { readonly kind: "release"; readonly id: number; readonly task: TaskId }
  | { readonly kind: "enosys"; readonly id: number }
  | { readonly kind: "stats"; readonly id: number }
  | { readonly kind: "processes"; readonly id: number }
  | { readonly kind: "stop"; readonly id: number }
  | { readonly kind: "watch"; readonly id: number; readonly path: string; readonly mask: number }
  | { readonly kind: "unwatch"; readonly id: number; readonly watch: number }
  /** Serves the inbound network service (`net/inbound.ts`) on `port`, transferred with the command; with `only`, for that one guest port. */
  | { readonly kind: "net"; readonly id: number; readonly port: MessagePort; readonly only?: number }
  | { readonly kind: "panic" };

/**
 * `died` is unsolicited: the kernel trapped and every channel is now dead. `port` reports a TCP
 * listener starting or stopping, and `watch` an inotify event for the subscription a `watch`
 * command's reply named.
 */
export type KernelEvent =
  | { readonly kind: "reply"; readonly id: number; readonly ok: true; readonly value: unknown }
  | {
      readonly kind: "reply";
      readonly id: number;
      readonly ok: false;
      readonly message: string;
      readonly failure?: BootFailure;
    }
  | { readonly kind: "died"; readonly message: string }
  | ({ readonly kind: "port" } & PortEvent)
  | { readonly kind: "watch"; readonly watch: number; readonly event: InotifyEvent }
  | { readonly kind: "net"; readonly event: RelayEvent };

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
  if (typeof value !== "number" || !Number.isInteger(value))
    throw new TypeError(`kernel worker message needs integer ${key}`);
  return value;
}

function optionalInteger(record: Fields, key: string): number | undefined {
  return record[key] === undefined ? undefined : integer(record, key);
}

function wasmSource(value: unknown): KernelWasmSource {
  if (value instanceof WebAssembly.Module || value instanceof ArrayBuffer) return value;
  if (value instanceof Uint8Array && value.buffer instanceof ArrayBuffer)
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError("boot needs a WebAssembly.Module or the module bytes");
}

export function parseCommand(value: unknown): KernelCommand {
  const record = fields(value);
  const kind = record["kind"];
  switch (kind) {
    case "boot": {
      const cpuCount = optionalInteger(record, "cpuCount");
      const runner = record["runner"] === undefined ? undefined : runnerConfig(record["runner"]);
      const storage = record["storage"] === undefined ? undefined : storageConfig(record["storage"]);
      const network = record["network"] === undefined ? undefined : networkConfig(record["network"]);
      return {
        kind,
        id: integer(record, "id"),
        wasm: wasmSource(record["wasm"]),
        ...(cpuCount === undefined ? {} : { cpuCount }),
        ...(runner === undefined ? {} : { runner }),
        ...(storage === undefined ? {} : { storage }),
        ...(network === undefined ? {} : { network })
      };
    }
    case "sync":
    case "storage":
      return { kind, id: integer(record, "id") };
    case "spawn": {
      const parent = optionalInteger(record, "parent");
      const { root } = record;
      if (root !== undefined && typeof root !== "boolean") throw new TypeError("root must be a boolean");
      return {
        kind,
        id: integer(record, "id"),
        ...(parent === undefined ? {} : { parent }),
        ...(root === true ? { root } : {})
      };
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
    case "watch": {
      const path = record["path"];
      if (typeof path !== "string") throw new TypeError("watch needs a path");
      return { kind, id: integer(record, "id"), path, mask: integer(record, "mask") };
    }
    case "unwatch":
      return { kind, id: integer(record, "id"), watch: integer(record, "watch") };
    case "net": {
      const port = record["port"];
      if (typeof port !== "object" || port === null || typeof (port as MessagePort).postMessage !== "function")
        throw new TypeError("net needs a transferred MessagePort");
      if (record["only"] === undefined) return { kind, id: integer(record, "id"), port: port as MessagePort };
      const only = integer(record, "only");
      if (only < 1 || only > 65_535) throw new TypeError("net only needs a TCP port");
      return { kind, id: integer(record, "id"), port: port as MessagePort, only };
    }
    case "panic":
      return { kind };
    default:
      throw new TypeError(`unknown kernel command ${String(kind)}`);
  }
}

function storageConfig(value: unknown): StorageConfig {
  const record = fields(value);
  const { kind, project, path } = record;
  if (kind === "opfs" && typeof project === "string" && project.length > 0) return { kind, project };
  if (kind === "directory" && typeof path === "string" && path.length > 0) return { kind, path };
  if (kind === "memory") return { kind };
  throw new TypeError("storage needs an OPFS project, a directory path, or kind memory");
}

function strings(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new TypeError(`${what} must be a list of strings`);
  return value;
}

/** Host names, and host rules with their methods in upper case. */
function allowEntries(value: unknown): readonly AllowEntry[] {
  if (!Array.isArray(value)) throw new TypeError("allow must be a list of host names and host rules");
  return value.map((entry: unknown): AllowEntry => {
    if (typeof entry === "string") return entry;
    const rule = fields(entry);
    if (typeof rule["host"] !== "string") throw new TypeError("a host rule needs a host name");
    return {
      host: rule["host"],
      methods: strings(rule["methods"], "a host rule's methods").map((method) => method.toUpperCase()),
      paths: strings(rule["paths"], "a host rule's paths")
    };
  });
}

function optionalPort(record: Fields, key: string): MessagePort | undefined {
  const port = record[key];
  if (port === undefined) return undefined;
  if (typeof port !== "object" || port === null || typeof (port as MessagePort).postMessage !== "function")
    throw new TypeError(`${key} needs a transferred MessagePort`);
  return port as MessagePort;
}

/** A policy from the page with DEFAULT_POLICY's value for each field it leaves out. */
function networkConfig(value: unknown): NetworkConfig & { readonly policy: RelayPolicy } {
  const record = fields(value);
  const { native } = record;
  const gateway = optionalPort(record, "gateway");
  const packageCache = optionalPort(record, "packageCache");
  if (native === undefined ? gateway === undefined : !(native instanceof WebAssembly.Module))
    throw new TypeError("network needs node-native.wasm compiled, or a gateway");
  const policy = record["policy"] === undefined ? {} : fields(record["policy"]);
  const relay = policy["serverRelay"] === undefined ? undefined : fields(policy["serverRelay"]);
  if (relay !== undefined && typeof relay["endpoint"] !== "string")
    throw new TypeError("serverRelay needs an endpoint URL");
  return {
    ...(native instanceof WebAssembly.Module ? { native } : {}),
    ...(packageCache === undefined ? {} : { packageCache }),
    ...(gateway === undefined ? {} : { gateway }),
    policy: {
      allow: policy["allow"] === undefined ? DEFAULT_POLICY.allow : allowEntries(policy["allow"]),
      methods:
        policy["methods"] === undefined
          ? DEFAULT_POLICY.methods
          : strings(policy["methods"], "methods").map((method) => method.toUpperCase()),
      headersTimeoutMs: optionalInteger(policy, "headersTimeoutMs") ?? DEFAULT_POLICY.headersTimeoutMs,
      maxRequestBody: optionalInteger(policy, "maxRequestBody") ?? DEFAULT_POLICY.maxRequestBody,
      allowPrivateNetwork: policy["allowPrivateNetwork"] === true,
      ...(relay === undefined
        ? {}
        : { serverRelay: { endpoint: String(relay["endpoint"]), hosts: strings(relay["hosts"], "serverRelay hosts") } })
    }
  };
}

const BOOT_FAILURES: readonly BootFailure[] = ["held-elsewhere", "corrupt", "version", "device", "seed"];

function bootFailure(value: unknown): BootFailure | undefined {
  return BOOT_FAILURES.find((failure) => failure === value);
}

function runnerConfig(value: unknown): RunnerConfig {
  const record = fields(value);
  const { entry, programs, shared } = record;
  if (typeof entry !== "string") throw new TypeError("runner needs an entry module URL");
  if (!Array.isArray(programs) || !programs.every((path) => typeof path === "string"))
    throw new TypeError("runner programs must be paths");
  const warm = optionalInteger(record, "warm");
  return { entry, programs, ...(shared === undefined ? {} : { shared }), ...(warm === undefined ? {} : { warm }) };
}

export function parseSnapshot(value: unknown): ProcessSnapshot {
  const record = fields(value);
  const { processes } = record;
  if (!Array.isArray(processes)) throw new TypeError("process snapshot needs a process list");
  return {
    channels: integer(record, "channels"),
    runners: integer(record, "runners"),
    threads: integer(record, "threads"),
    processes: processes.map((entry: unknown) => {
      const process = fields(entry);
      const { tasks } = process;
      if (!Array.isArray(tasks) || !tasks.every((task) => typeof task === "number"))
        throw new TypeError("process tasks must be numbers");
      return { pid: integer(process, "pid"), tasks, runner: process["runner"] === true };
    })
  };
}

function sockAddr(value: unknown): SockAddr {
  const record = fields(value);
  const { family } = record;
  if (family === "unix" && typeof record["path"] === "string") return { family, path: record["path"] };
  if ((family === "inet" || family === "inet6") && typeof record["address"] === "string") {
    return { family, address: record["address"], port: integer(record, "port") };
  }
  throw new TypeError("port event needs a socket address");
}

function nameBytes(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError("an inotify event's name_bytes must be a Uint8Array");
  return value;
}

function inotifyEvent(value: unknown): InotifyEvent {
  const record = fields(value);
  return {
    wd: integer(record, "wd"),
    mask: integer(record, "mask"),
    cookie: integer(record, "cookie"),
    name: String(record["name"]),
    name_bytes: nameBytes(record["name_bytes"])
  };
}

export function parseEvent(value: unknown): KernelEvent {
  const record = fields(value);
  if (record["kind"] === "died") return { kind: "died", message: String(record["message"]) };
  if (record["kind"] === "port")
    return {
      kind: "port",
      addr: sockAddr(record["addr"]),
      pid: integer(record, "pid"),
      listening: record["listening"] === true
    };
  if (record["kind"] === "watch")
    return { kind: "watch", watch: integer(record, "watch"), event: inotifyEvent(record["event"]) };
  if (record["kind"] === "net") return { kind: "net", event: fields(record["event"]) as RelayEvent };
  if (record["kind"] !== "reply") throw new TypeError(`unknown kernel event ${String(record["kind"])}`);
  const id = integer(record, "id");
  if (record["ok"] === true) return { kind: "reply", id, ok: true, value: record["value"] };
  const failure = bootFailure(record["failure"]);
  return {
    kind: "reply",
    id,
    ok: false,
    message: String(record["message"]),
    ...(failure === undefined ? {} : { failure })
  };
}

export function parseOpened(value: unknown): OpenedChannel {
  const record = fields(value);
  const task = integer(record, "task");
  const endpoint = fields(record["endpoint"]);
  const { channel, doorbell } = endpoint;
  if (!(channel instanceof SharedArrayBuffer) || !(doorbell instanceof SharedArrayBuffer))
    throw new TypeError("opened channel needs two SharedArrayBuffers");
  if (!isTaskId(task)) throw new TypeError(`opened channel has invalid task ${task}`);
  return { task, endpoint: { channel, doorbell } };
}

export function parseStats(value: unknown): KernelServerStats {
  const record = fields(value);
  return {
    calls: integer(record, "calls"),
    parks: integer(record, "parks"),
    spinHits: integer(record, "spinHits"),
    yields: integer(record, "yields")
  };
}

/** The kernel's live heap and, when `/` persists, every device call it made so far. */
export type StorageStats = { readonly heapBytes: number; readonly device: DeviceTimings | undefined };

export function parseStorageStats(value: unknown): StorageStats {
  const record = fields(value);
  const device = record["device"];
  return {
    heapBytes: integer(record, "heapBytes"),
    device: device === null || device === undefined ? undefined : (fields(device) as DeviceTimings)
  };
}

export function parseCounts(value: unknown): Map<number, number> {
  if (!Array.isArray(value)) throw new TypeError("enosys counts must be an array");
  const counts = new Map<number, number>();
  for (const entry of value) {
    if (!Array.isArray(entry) || typeof entry[0] !== "number" || typeof entry[1] !== "number")
      throw new TypeError("enosys count entries are [number, count] pairs");
    counts.set(entry[0], entry[1]);
  }
  return counts;
}
