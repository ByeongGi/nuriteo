// The host adapter for a Node worker_threads worker. Imported before runNode, so it holds the
// worker's own `process` after Node's bootstrap replaces the global one.
import process from "node:process";
import { parentPort } from "node:worker_threads";

import type { ResourceProbe } from "../src/bindings/process.ts";
import { captureHost } from "../src/host.ts";
import type { Host } from "../src/host.ts";

export function nodeWorkerHost(onExit: (code: number) => void): { host: Host; probe: ResourceProbe } {
  const port = parentPort;
  if (port === null) throw new Error("the node worker host must run in a worker thread");
  const host = captureHost(
    {
      onRejection(hooks) {
        process.on("unhandledRejection", (reason, promise) => hooks.unhandled(promise, reason));
        process.on("rejectionHandled", (promise: Promise<unknown>) => hooks.handled(promise));
      },
      onEscapedError(handler) {
        process.on("uncaughtException", handler);
      },
      exit(code) {
        onExit(code);
        return process.exit(code);
      }
    },
    (text) => process.stderr.write(text)
  );
  const probe: ResourceProbe = {
    memoryUsage: () => {
      const usage = process.memoryUsage();
      return { rss: usage.rss, heapTotal: usage.heapTotal, heapUsed: usage.heapUsed, external: usage.external, arrayBuffers: usage.arrayBuffers };
    }
  };
  return { host, probe };
}
