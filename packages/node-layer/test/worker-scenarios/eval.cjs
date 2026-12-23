const { Worker } = require("node:worker_threads");
const w = new Worker(
  `
  const { parentPort, workerData } = require("node:worker_threads");
  parentPort.postMessage({ argv: process.argv.slice(2), env: process.env.ONLY, other: process.env.HOME === undefined, data: workerData, execArgv: process.execArgv });
`,
  {
    eval: true,
    argv: ["a", 1],
    env: { ONLY: "yes" },
    workerData: [1, { x: 2n }],
    execArgv: ["--no-warnings"],
    resourceLimits: { maxOldGenerationSizeMb: 64 }
  }
);
w.on("message", (m) => console.log(require("node:util").inspect(m)));
w.on("exit", (c) => console.log("exit", c));
