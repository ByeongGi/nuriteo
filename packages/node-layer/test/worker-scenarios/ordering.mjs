// A worker's last parentPort messages arrive before its 'exit', and every message on a transferred port arrives.
import { Worker, MessageChannel } from "node:worker_threads";
const { port1, port2 } = new MessageChannel();
let viaParent = 0;
let viaPort = 0;
// Node delivers a worker's parentPort messages before 'exit'; a transferred port's come when
// they come, so they are counted until all 300 are in rather than at a fixed moment.
let allViaPort;
const portDone = new Promise((resolve) => (allViaPort = resolve));
port1.on("message", () => {
  if (++viaPort === 300) allViaPort();
});
const worker = new Worker(
  `const { parentPort, workerData } = require("node:worker_threads");
   for (let i = 0; i < 300; i++) { parentPort.postMessage(i); workerData.port.postMessage(i); }
   process.exit(4);`,
  { eval: true, workerData: { port: port2 }, transferList: [port2] }
);
worker.on("message", () => viaParent++);
const [code, beforeExit] = await new Promise((resolve) => worker.on("exit", (c) => resolve([c, viaParent])));
console.log("exit", code, "parentPort messages before exit", beforeExit);
await portDone;
console.log("transferred port messages", viaPort);
port1.close();
