// A worker's last messages on every port arrive before its 'exit', though the engine orders messages only per port.
import { Worker, MessageChannel } from "node:worker_threads";
const { port1, port2 } = new MessageChannel();
let viaParent = 0;
let viaPort = 0;
port1.on("message", () => viaPort++);
const worker = new Worker(
  `const { parentPort, workerData } = require("node:worker_threads");
   for (let i = 0; i < 300; i++) { parentPort.postMessage(i); workerData.port.postMessage(i); }
   process.exit(4);`,
  { eval: true, workerData: { port: port2 }, transferList: [port2] }
);
worker.on("message", () => viaParent++);
worker.on("exit", (code) => {
  console.log("exit", code, "parentPort messages before exit", viaParent);
  setImmediate(() => { console.log("transferred port messages", viaPort); port1.close(); });
});
