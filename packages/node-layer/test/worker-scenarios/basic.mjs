import { Worker, isMainThread, threadId } from "node:worker_threads";
const t0 = performance.now();
const w = new Worker(new URL("./child.mjs", import.meta.url), { workerData: { n: 21 } });
// 'online' and the first message come in either order; 'exit' comes after both.
const online = new Promise((resolve) => w.on("online", () => resolve((performance.now() - t0) > 0)));
const message = new Promise((resolve) => w.on("message", resolve));
w.on("error", (e) => console.log("error", e.message));
w.on("exit", async (code) => {
  console.log("online", await online);
  console.log("message", JSON.stringify(await message));
  console.log("exit", code, isMainThread, threadId);
});
