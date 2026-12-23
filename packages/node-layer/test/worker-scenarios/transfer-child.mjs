import { workerData } from "node:worker_threads";
const { port, ab, sab, mem, mod } = workerData;
Atomics.store(new Int32Array(sab), 0, 7);
new Int32Array(mem.buffer)[0] = 9;
port.postMessage({
  ab: ab.byteLength,
  mod: mod instanceof WebAssembly.Module,
  memShared: mem.buffer instanceof SharedArrayBuffer
});
port.close();
