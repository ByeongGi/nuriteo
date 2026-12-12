const { AsyncLocalStorage } = require("node:async_hooks");
const { MessageChannel, Worker } = require("node:worker_threads");
const als = new AsyncLocalStorage();
const seen = new Map();
const mark = (label) => seen.set(label, als.getStore() ?? "-");
let channel;
als.run("created", () => { channel = new MessageChannel(); });
als.run("listener", () => channel.port1.on("message", () => { mark("port message listener"); channel.port1.close(); }));
channel.port1.on("close", () => mark("port close event"));
als.run("sender", () => channel.port2.postMessage(1));
als.run("worker", () => {
  const worker = new Worker("require('node:worker_threads').parentPort.postMessage(1)", { eval: true });
  worker.on("message", () => mark("worker message listener"));
  worker.on("exit", () => { mark("worker exit event"); for (const [l, s] of [...seen].sort()) console.log(`${l}: ${s}`); });
});
