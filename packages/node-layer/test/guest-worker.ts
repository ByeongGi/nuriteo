// One guest process: boots Node's lib/ against the kernel channel it was given and reports how
// it ended. The harness owns the descriptors it opens as stdio.
import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

import { endpoint, message } from "../../protocol/test/kernel-channel/harness.ts";
import type { BuiltinSources } from "../src/builtins.ts";
import { runNode } from "../src/run-node.ts";
import type { RunNodeHandle } from "../src/run-node.ts";
import { nodeWorkerHost } from "./node-host.ts";

const port = parentPort;
if (port === null) throw new Error("guest-worker must run in a worker thread");
const data = message(workerData);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const stdio = strings(data["stdio"]);
const env = Object.fromEntries(Object.entries(message(data["env"])).map(([key, value]) => [key, String(value)]));

// Node's bootstrap replaces the global performance with its own, whose clock starts at boot.
const now = performance.now.bind(performance);
const t0 = now();
const lib: unknown = JSON.parse(fs.readFileSync(String(data["libPath"]), "utf8"));
if (typeof lib !== "object" || lib === null) throw new Error("node-lib.json is not an object");
const sources: BuiltinSources = Object.fromEntries(Object.entries(lib).map(([id, source]) => [id, String(source)]));
const tLib = now();
let tBoot = 0;
let handle: RunNodeHandle | undefined;

function nativeModule(value: unknown): WebAssembly.Module {
  if (!(value instanceof WebAssembly.Module)) throw new Error("workerData.native is not a WebAssembly.Module");
  return value;
}

const toPlain = (map: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> =>
  Object.fromEntries([...map].map(([name, members]) => [name, [...members].sort()]));

const { host, probe } = nodeWorkerHost((code) => {
  const use = handle?.bindingUse();
  port.postMessage({
    kind: "exit",
    code,
    timings: { libLoadMs: tLib - t0, bootMs: tBoot - tLib, totalMs: now() - t0 },
    touched: use === undefined ? {} : toPlain(use.touched),
    missing: use === undefined ? {} : toPlain(use.missing),
    compiled: handle?.compiledBuiltins().length ?? 0
  });
});

handle = runNode({
  argv: strings(data["argv"]),
  env,
  cwd: String(data["cwd"]),
  channel: endpoint(data["endpoint"]),
  lib: sources,
  native: nativeModule(data["native"]),
  host,
  probe,
  stdio: [stdio[0], stdio[1], stdio[2]],
  onBootstrapped: () => {
    tBoot = now();
    port.postMessage({ kind: "bootstrapped", ms: tBoot - t0, heapUsed: probe.memoryUsage().heapUsed });
  }
});
port.postMessage({ kind: "started" });
