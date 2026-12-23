const { Worker } = require("node:worker_threads");
const run = (code, opts = {}) =>
  new Promise((resolve) => {
    const w = new Worker(code, { eval: true, ...opts });
    const seen = [];
    w.on("message", (m) => seen.push("message:" + m));
    w.on("error", (e) => seen.push(`error:${e.constructor.name}:${e.message}`));
    w.on("exit", (c) => {
      seen.push("exit:" + c);
      resolve(seen.join(" "));
    });
    const terminate = () => w.terminate().then((c) => seen.push("terminated:" + c));
    // A spinning worker is terminated once it said it spins, not after a fixed time it may not have started in.
    if (opts.terminateOnMessage) w.once("message", terminate);
    if (opts.terminateAfter !== undefined) setTimeout(terminate, opts.terminateAfter);
  });
(async () => {
  console.log(await run(`throw new TypeError("boom")`));
  console.log(await run(`require("node:worker_threads").parentPort.postMessage("last"); process.exit(3)`));
  console.log(await run(`Promise.reject(new Error("rejected"))`));
  console.log(
    await run(`require("node:worker_threads").parentPort.postMessage("spin"); for (;;) {}`, {
      terminateOnMessage: true
    })
  );
  console.log(await run(`setInterval(() => {}, 1000)`, { terminateAfter: 50 }));
  // Terminates land at different points of a worker's start, where it may be inside a system call;
  // Node itself exits 0 or 1 depending on how far the start got, so only the events are compared.
  let onlyExit = 0;
  for (let after = 0; after <= 30; after += 3)
    onlyExit += /^exit:\d+$/.test(await run(`setInterval(() => {}, 1000)`, { terminateAfter: after })) ? 1 : 0;
  console.log(`terminated while starting: ${onlyExit} of 11 heard only 'exit'`);
  console.log(
    await run(
      `process.on("exit", (c) => require("node:worker_threads").parentPort.postMessage("exit handler " + c)); process.exitCode = 5`
    )
  );
})();
