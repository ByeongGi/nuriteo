// receiveMessageOnPort in a worker blocked in Atomics.wait, as tinypool and Piscina take tasks.
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";
const { port1, port2 } = new MessageChannel();
const flag = new Int32Array(new SharedArrayBuffer(4));
const worker = new Worker(
  `const { workerData: { port, flag }, receiveMessageOnPort } = require("node:worker_threads");
   const got = [];
   while (got.length < 3) {
     Atomics.wait(flag, 0, got.length);
     for (let m = receiveMessageOnPort(port); m !== undefined; m = receiveMessageOnPort(port)) got.push(m.message);
   }
   port.postMessage(got);`,
  { eval: true, workerData: { port: port2, flag }, transferList: [port2] }
);
for (const value of [{ a: 1 }, new Map([[1, 2n]]), Buffer.from("hi")]) {
  port1.postMessage(value);
  Atomics.add(flag, 0, 1);
  Atomics.notify(flag, 0);
}
// The port's reply and the worker's 'exit' come in either order: print the reply first.
const received = new Promise((resolve) => port1.once("message", (got) => {
  resolve(`blocked worker received ${got.length} ${JSON.stringify(got[0])} ${got[1] instanceof Map} ${got[2].constructor.name}`);
  port1.close();
}));
worker.on("exit", async (code) => {
  console.log(await received);
  console.log("exit", code);
});
