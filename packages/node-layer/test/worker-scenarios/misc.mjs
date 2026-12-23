// One step at a time, so the output order does not depend on which worker finishes first.
import { once } from "node:events";
import { Worker, BroadcastChannel, setEnvironmentData, getEnvironmentData, SHARE_ENV } from "node:worker_threads";

setEnvironmentData("k", { v: 1 });
const bc = new BroadcastChannel("chan");
const heard = once(bc, "message");
const w = new Worker(
  `
const { BroadcastChannel, getEnvironmentData, parentPort, Worker } = require("node:worker_threads");
const bc = new BroadcastChannel("chan"); bc.postMessage("from worker " + JSON.stringify(getEnvironmentData("k"))); bc.close();
const nested = new Worker("require('node:worker_threads').parentPort.postMessage('nested ' + require('node:worker_threads').threadId)", { eval: true });
nested.on("message", (m) => parentPort.postMessage(m));
`,
  { eval: true }
);
// Listen before awaiting anything: the worker may post and exit while an earlier await waits.
const message = once(w, "message");
const exited = once(w, "exit");
console.log("broadcast", (await heard)[0].data);
bc.close();
console.log((await message)[0]);
console.log("exit", (await exited)[0]);

const quiet = new Worker("setInterval(() => {}, 1000)", { eval: true });
quiet.unref();

const out = new Worker("console.log('captured'); process.stderr.write('err\\n')", {
  eval: true,
  stdout: true,
  stderr: true
});
let text = "";
out.stdout.on("data", (d) => (text += d));
out.stderr.on("data", (d) => (text += d));
await once(out, "exit");
console.log("stdio", JSON.stringify([...text].sort().join("")));

const shared = new Worker("process.env.FROM_WORKER = '1'", { eval: true, env: SHARE_ENV });
await once(shared, "exit");
console.log("share env", process.env.FROM_WORKER);
console.log("environment data", JSON.stringify(getEnvironmentData("k")), getEnvironmentData("other"));
