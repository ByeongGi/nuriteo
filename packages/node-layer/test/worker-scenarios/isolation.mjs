import { Worker } from "node:worker_threads";

globalThis.__vkResidue = "main";
const code =
  'const { parentPort } = require("node:worker_threads"); parentPort.postMessage(typeof globalThis.__vkResidue); globalThis.__vkResidue = "worker";';
const run = () =>
  new Promise((resolve, reject) => {
    const worker = new Worker(code, { eval: true });
    worker.once("message", resolve);
    worker.once("error", reject);
  });
const seen = [];
for (let round = 0; round < 3; round += 1) seen.push(await run());
seen.push(...(await Promise.all(Array.from({ length: 8 }, run))));
console.log("globals left by the process or other workers, as each worker saw them:", seen.join(","));
