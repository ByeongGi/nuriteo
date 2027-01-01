import { MemoryDevice, timedDevice } from "../storage-opfs/device.ts";
import type { DeviceTimings, StorageDevice } from "../storage-opfs/device.ts";
import { opfsSlotDirectory } from "../storage-opfs/opfs-directory.ts";
import { SlotDevice } from "../storage-opfs/slot-device.ts";
import { InboundNet } from "../net/inbound.ts";
import { KernelBootError } from "./kernel-module.ts";
import { parseCommand } from "./kernel-worker-protocol.ts";
import type {
  KernelCommand,
  KernelEvent,
  NetworkConfig,
  RunnerConfig,
  StorageConfig
} from "./kernel-worker-protocol.ts";
import { NO_RELAY } from "./kernel-host.ts";
import type { KernelNet, NetRelay } from "./kernel-host.ts";
import { ProcessHost, SpawnRefused } from "./process-host.ts";
import type { RunnerFactory } from "./process-host.ts";
import { browserWorkerRunners, nodeWorkerRunners } from "./worker-runner.ts";

type Port = {
  readonly post: (event: KernelEvent) => void;
  readonly listen: (listener: (data: unknown) => void) => void;
};

/** The same entry runs as a browser module worker and as a Node `worker_threads` worker. */
async function workerPort(): Promise<Port> {
  if (typeof process === "object" && typeof process.versions?.node === "string") {
    const { parentPort } = await import("node:worker_threads");
    if (parentPort === null) throw new Error("kernel-worker must run in a worker thread");
    return { post: (event) => parentPort.postMessage(event), listen: (listener) => parentPort.on("message", listener) };
  }
  return {
    post: (event) => postMessage(event),
    listen: (listener) => addEventListener("message", (message: MessageEvent<unknown>) => listener(message.data))
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

const ENOSYS = 38;
const isNode = typeof process === "object" && typeof process.versions?.node === "string";

async function runners(config: RunnerConfig | undefined): Promise<RunnerFactory> {
  if (config === undefined) {
    return () => {
      throw new SpawnRefused(ENOSYS, "the kernel was booted without a process runner");
    };
  }
  const options = {
    entry: config.entry,
    programs: new Set(config.programs),
    shared: config.shared,
    ...(config.warm === undefined ? {} : { warm: config.warm })
  };
  return isNode ? nodeWorkerRunners(options) : browserWorkerRunners(options);
}

/** The device `/` persists on and what to undo when the kernel goes away. */
type OpenedStorage = { readonly device: StorageDevice; readonly close: () => void };

/** Opens a project's OPFS store under the project's Web Lock, which stays held until the worker ends. */
async function openProject(project: string): Promise<OpenedStorage> {
  const release = await new Promise<() => void>((resolve, reject) => {
    navigator.locks
      .request(`vk-storage:${project}`, { ifAvailable: true }, (lock) => {
        if (lock === null) {
          reject(new KernelBootError("held-elsewhere", `project ${project} is open in another tab`));
          return undefined;
        }
        return new Promise<void>((held) => resolve(held));
      })
      .catch(reject);
  });
  try {
    const device = await SlotDevice.open(await opfsSlotDirectory(project));
    return {
      device,
      close: () => {
        device.close();
        release();
      }
    };
  } catch (error) {
    release();
    throw new KernelBootError("device", `opening the store of ${project}: ${describe(error)}`);
  }
}

async function openStorage(config: StorageConfig): Promise<OpenedStorage> {
  switch (config.kind) {
    case "opfs":
      return openProject(config.project);
    case "directory": {
      const { NodeDevice } = await import("../storage-opfs/node-device.ts");
      const device = new NodeDevice(config.path);
      return { device, close: () => device.close() };
    }
    case "memory":
      return { device: new MemoryDevice(), close: () => undefined };
    default: {
      const exhaustive: never = config;
      throw new Error(`unhandled storage ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** The relays of a kernel booted with a network, loaded only then: fetches, and the gateway before them. */
async function outboundRelay(
  network: NetworkConfig,
  post: (event: KernelEvent) => void
): Promise<(net: KernelNet) => NetRelay> {
  const { native, gateway } = network;
  const fetches = native === undefined ? undefined : await fetchRelay({ ...network, native }, post);
  if (gateway === undefined) return fetches ?? (() => NO_RELAY);
  const { GatewayRelay } = await import("../net/gateway-relay.ts");
  return (net) => new GatewayRelay(net, gateway, fetches?.(net));
}

/** The fetch relay; its events go to the page. */
async function fetchRelay(
  network: NetworkConfig & { readonly native: WebAssembly.Module },
  post: (event: KernelEvent) => void
): Promise<(net: KernelNet) => NetRelay> {
  const [{ FetchRelay }, { DEFAULT_POLICY }, { PackageCacheClient }] = await Promise.all([
    import("../net/fetch-relay.ts"),
    import("../net/relay-policy.ts"),
    import("../net/package-cache.ts")
  ]);
  const pageOrigin = typeof location === "object" ? location.origin : undefined;
  const policy = { ...DEFAULT_POLICY, ...network.policy };
  const packageCache =
    network.packageCache === undefined
      ? undefined
      : new PackageCacheClient(network.packageCache, { timeoutMs: policy.headersTimeoutMs });
  return (net) =>
    new FetchRelay(net, {
      native: network.native,
      policy,
      ...(pageOrigin === undefined ? {} : { pageOrigin }),
      ...(packageCache === undefined ? {} : { packageCache }),
      onEvent: (event) => post({ kind: "net", event })
    });
}

const port = await workerPort();
let host: ProcessHost | undefined;
let deviceTimings: DeviceTimings | undefined;
const watches = new Map<number, () => void>();
const inbound = new InboundNet();
let lastWatch = 0;
/** The ports from the first boot request; a boot retried after "held-elsewhere" comes without them, since a port transfers once. */
let networkPorts: Pick<NetworkConfig, "packageCache" | "gateway"> = {};

function running(): ProcessHost {
  if (host === undefined) throw new Error("kernel is not booted");
  return host;
}

async function execute(command: Exclude<KernelCommand, { kind: "panic" }>): Promise<unknown> {
  switch (command.kind) {
    case "boot": {
      if (host !== undefined) throw new Error("kernel is already booted");
      networkPorts = {
        ...networkPorts,
        ...(command.network?.packageCache && { packageCache: command.network.packageCache }),
        ...(command.network?.gateway && { gateway: command.network.gateway })
      };
      const storage = command.storage === undefined ? undefined : await openStorage(command.storage);
      const timed = storage === undefined ? undefined : timedDevice(storage.device);
      deviceTimings = timed?.timings;
      let booted: ProcessHost;
      try {
        const network = command.network === undefined ? undefined : { ...command.network, ...networkPorts };
        const outbound = network === undefined ? undefined : await outboundRelay(network, port.post);
        booted = await ProcessHost.boot(command.wasm, {
          ...(command.cpuCount === undefined ? {} : { cpuCount: command.cpuCount }),
          ...(timed === undefined ? {} : { storage: timed.device }),
          factory: await runners(command.runner),
          onDeath: (error, panic) => port.post({ kind: "died", message: panic ?? describe(error) }),
          onPortEvent: (event) => {
            port.post({ kind: "port", ...event });
            inbound.portEvent(event);
          },
          relay: inbound.relay(outbound)
        });
      } catch (error) {
        storage?.close();
        throw error;
      }
      host = booted;
      booted.kernel.installPrograms(command.runner?.programs ?? []);
      booted.kernel.run().catch((error: unknown) => port.post({ kind: "died", message: describe(error) }));
      return null;
    }
    case "spawn":
      return running().spawn(command.parent, command.root === true);
    case "thread":
      return running().thread(command.sibling);
    case "release":
      return running().release(command.task);
    case "enosys":
      return [...running().kernel.enosysCounts()];
    case "stats":
      return { ...running().kernel.server.stats };
    case "processes":
      return running().snapshot();
    case "sync":
      running().kernel.sync();
      return null;
    case "storage":
      return { heapBytes: running().kernel.heapBytes, device: deviceTimings ?? null };
    case "stop": {
      const { kernel } = running();
      try {
        kernel.sync();
      } finally {
        kernel.server.stop();
      }
      return null;
    }
    case "watch": {
      lastWatch += 1;
      const watch = lastWatch;
      watches.set(
        watch,
        running().kernel.watch(command.path, command.mask, (event) => port.post({ kind: "watch", watch, event }))
      );
      return watch;
    }
    case "net":
      running();
      inbound.serve(command.port, command.only);
      return null;
    case "unwatch": {
      const stop = watches.get(command.watch);
      watches.delete(command.watch);
      stop?.();
      return stop !== undefined;
    }
    default: {
      const exhaustive: never = command;
      throw new Error(`unhandled kernel command ${JSON.stringify(exhaustive)}`);
    }
  }
}

port.listen((data) => {
  const command = parseCommand(data);
  if (command.kind === "panic") {
    running().kernel.injectPanic();
    return;
  }
  execute(command).then(
    (value) => port.post({ kind: "reply", id: command.id, ok: true, value }),
    (error: unknown) =>
      port.post({
        kind: "reply",
        id: command.id,
        ok: false,
        message: describe(error),
        ...(error instanceof KernelBootError ? { failure: error.failure } : {})
      })
  );
});
