import { Worker } from "node:worker_threads";
const N = 4,
  SIZE = 1 << 16;
const data = new Int32Array(new SharedArrayBuffer(SIZE * 4));
for (let i = 0; i < SIZE; i++) data[i] = i % 97;
const sums = new Int32Array(new SharedArrayBuffer(4 * (N + 1)));
const code = `
const { workerData: { data, sums, index, n } } = require("node:worker_threads");
const chunk = data.length / n; let s = 0;
for (let i = index * chunk; i < (index + 1) * chunk; i++) s += data[i];
Atomics.store(sums, index + 1, s); Atomics.add(sums, 0, 1); Atomics.notify(sums, 0);`;
const workers = Array.from(
  { length: N },
  (_, index) => new Worker(code, { eval: true, workerData: { data, sums, index, n: N } })
);
let done = 0;
for (const w of workers)
  w.on("exit", () => {
    if (++done === N) {
      console.log(
        "all",
        Atomics.load(sums, 0),
        sums.slice(1).reduce((a, b) => a + b, 0),
        data.reduce((a, b) => a + b, 0)
      );
    }
  });
