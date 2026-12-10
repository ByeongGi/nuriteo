import { parseCommand } from "./kernel-worker-protocol.ts";
import type { KernelCommand, KernelEvent, RunnerConfig } from "./kernel-worker-protocol.ts";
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
  const options = { entry: config.entry, programs: new Set(config.programs), shared: config.shared };
  return isNode ? nodeWorkerRunners(options) : browserWorkerRunners(options);
}

const port = await workerPort();
let host: ProcessHost | undefined;
const watches = new Map<number, () => void>();
let lastWatch = 0;

function running(): ProcessHost {
  if (host === undefined) throw new Error("kernel is not booted");
  return host;
}

async function execute(command: Exclude<KernelCommand, { kind: "panic" }>): Promise<unknown> {
  switch (command.kind) {
    case "boot": {
      if (host !== undefined) throw new Error("kernel is already booted");
      const booted = await ProcessHost.boot(command.wasm, {
        ...(command.cpuCount === undefined ? {} : { cpuCount: command.cpuCount }),
        factory: await runners(command.runner),
        onDeath: (error, panic) => port.post({ kind: "died", message: panic ?? describe(error) }),
        onPortEvent: (event) => port.post({ kind: "port", ...event })
      });
      host = booted;
      booted.kernel.installPrograms(command.runner?.programs ?? []);
      booted.kernel.run().catch((error: unknown) => port.post({ kind: "died", message: describe(error) }));
      return null;
    }
    case "spawn":
      return running().spawn(command.parent);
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
    case "stop":
      running().kernel.server.stop();
      return null;
    case "watch": {
      lastWatch += 1;
      const watch = lastWatch;
      watches.set(watch, running().kernel.watch(command.path, command.mask, (event) => port.post({ kind: "watch", watch, event })));
      return watch;
    }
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
    (error: unknown) => port.post({ kind: "reply", id: command.id, ok: false, message: describe(error) })
  );
});
