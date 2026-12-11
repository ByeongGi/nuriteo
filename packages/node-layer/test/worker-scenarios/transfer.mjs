import { Worker, MessageChannel, receiveMessageOnPort, markAsUntransferable } from "node:worker_threads";
const { port1, port2 } = new MessageChannel();
const ab = new ArrayBuffer(8);
const sab = new SharedArrayBuffer(8);
const mem = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
const mod = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const w = new Worker(new URL("./transfer-child.mjs", import.meta.url), { workerData: { port: port2, ab, sab, mem, mod }, transferList: [port2, ab] });
console.log("ab detached", ab.byteLength);
port1.on("message", (m) => {
  console.log("via port", JSON.stringify(m), new Int32Array(sab)[0], new Int32Array(mem.buffer)[0]);
  port1.close();
});
w.on("exit", (c) => {
  console.log("exit", c);
  const { port1: a, port2: b } = new MessageChannel();
  a.postMessage({ hello: 1 });
  console.log("sync receive", JSON.stringify(receiveMessageOnPort(b)), receiveMessageOnPort(b));
  const marked = new ArrayBuffer(4); markAsUntransferable(marked);
  try { a.postMessage(marked, [marked]); console.log("no throw", marked.byteLength); } catch (e) { console.log("untransferable", e.name); }
  try { a.postMessage(1, [a]); } catch (e) { console.log("source port", e.name, e.message); }
  try { a.postMessage(() => 1); } catch (e) { console.log("clone", e.name); }
  a.close(); b.on("close", () => console.log("b closed"));
});
