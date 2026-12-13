const { Worker } = require("node:worker_threads");
const run = (code, opts = {}) => new Promise((resolve) => {
  const w = new Worker(code, { eval: true, ...opts });
  const seen = [];
  w.on("message", (m) => seen.push("message:" + m));
  w.on("error", (e) => seen.push(`error:${e.constructor.name}:${e.message}`));
  w.on("exit", (c) => { seen.push("exit:" + c); resolve(seen.join(" ")); });
  const terminate = () => w.terminate().then((c) => seen.push("terminated:" + c));
  // A spinning worker is terminated once it said it spins, not after a fixed time it may not have started in.
  if (opts.terminateOnMessage) w.once("message", terminate);
  if (opts.terminateAfter !== undefined) setTimeout(terminate, opts.terminateAfter);
});
(async () => {
  console.log(await run(`throw new TypeError("boom")`));
  console.log(await run(`require("node:worker_threads").parentPort.postMessage("last"); process.exit(3)`));
  console.log(await run(`Promise.reject(new Error("rejected"))`));
  console.log(await run(`require("node:worker_threads").parentPort.postMessage("spin"); for (;;) {}`, { terminateOnMessage: true }));
  console.log(await run(`setInterval(() => {}, 1000)`, { terminateAfter: 50 }));
  console.log(await run(`process.on("exit", (c) => require("node:worker_threads").parentPort.postMessage("exit handler " + c)); process.exitCode = 5`));
})();
