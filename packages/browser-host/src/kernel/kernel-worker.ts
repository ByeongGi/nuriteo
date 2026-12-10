import { KernelHost } from "./kernel-host.ts";
import { parseCommand } from "./kernel-worker-protocol.ts";
import type { KernelCommand, KernelEvent } from "./kernel-worker-protocol.ts";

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

const port = await workerPort();
let host: KernelHost | undefined;

function running(): KernelHost {
  if (host === undefined) throw new Error("kernel is not booted");
  return host;
}

async function execute(command: Exclude<KernelCommand, { kind: "panic" }>): Promise<unknown> {
  switch (command.kind) {
    case "boot": {
      if (host !== undefined) throw new Error("kernel is already booted");
      const booted = await KernelHost.boot(command.wasm, {
        ...(command.cpuCount === undefined ? {} : { cpuCount: command.cpuCount }),
        onDeath: (error, panic) => port.post({ kind: "died", message: panic ?? describe(error) })
      });
      host = booted;
      booted.run().catch((error: unknown) => port.post({ kind: "died", message: describe(error) }));
      return null;
    }
    case "spawn":
      return running().spawn(command.parent);
    case "thread":
      return running().thread(command.sibling);
    case "release":
      return running().release(command.task);
    case "enosys":
      return [...running().enosysCounts()];
    case "stats":
      return { ...running().server.stats };
    case "stop":
      running().server.stop();
      return null;
    default: {
      const exhaustive: never = command;
      throw new Error(`unhandled kernel command ${JSON.stringify(exhaustive)}`);
    }
  }
}

port.listen((data) => {
  const command = parseCommand(data);
  if (command.kind === "panic") {
    running().injectPanic();
    return;
  }
  execute(command).then(
    (value) => port.post({ kind: "reply", id: command.id, ok: true, value }),
    (error: unknown) => port.post({ kind: "reply", id: command.id, ok: false, message: describe(error) })
  );
});
