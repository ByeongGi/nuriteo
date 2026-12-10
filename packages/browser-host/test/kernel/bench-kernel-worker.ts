import { Session } from "node:inspector/promises";
import { MessagePort, workerData } from "node:worker_threads";

/** The real kernel worker, plus a V8 CPU profiler driven over a side port so the kernel's own protocol stays untouched. */
const data: unknown = workerData;
const control = typeof data === "object" && data !== null && "control" in data ? data.control : undefined;
if (!(control instanceof MessagePort)) throw new Error("bench kernel worker needs a control port");
const session = new Session();
session.connect();
await session.post("Profiler.enable");
await session.post("Profiler.setSamplingInterval", { interval: 100 });
control.on("message", (command: unknown) => {
  if (command === "start") {
    session.post("Profiler.start").then(() => control.postMessage("started"));
  } else if (command === "stop") {
    session.post("Profiler.stop").then(({ profile }) => control.postMessage(JSON.stringify(profile)));
  }
});

await import("../../src/kernel/kernel-worker.ts");
