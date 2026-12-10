import { Worker, isMainThread, threadId } from "node:worker_threads";
const t0 = performance.now();
const w = new Worker(new URL("./child.mjs", import.meta.url), { workerData: { n: 21 } });
w.on("online", () => console.log("online", (performance.now() - t0) > 0));
w.on("message", (m) => console.log("message", JSON.stringify(m)));
w.on("error", (e) => console.log("error", e.message));
w.on("exit", (code) => console.log("exit", code, isMainThread, threadId));
