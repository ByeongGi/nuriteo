// Messages a worker posts right before parentPort.close() all arrive: a large one in the inbox, one
// past the inbox through the engine, each followed by a small one.
import { once } from "node:events";
import { Worker } from "node:worker_threads";

for (const size of [20 << 20, (64 << 20) + 1]) {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     parentPort.postMessage(new Uint8Array(workerData)); parentPort.postMessage("small"); parentPort.close();`,
    { eval: true, workerData: size }
  );
  worker.on("message", (m) => console.log(typeof m === "string" ? m : `large ${m.byteLength}`));
  console.log("exit", (await once(worker, "exit"))[0]);
}
