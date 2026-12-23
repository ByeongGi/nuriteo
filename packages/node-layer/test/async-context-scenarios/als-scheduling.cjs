const { AsyncLocalStorage } = require("node:async_hooks");
const { EventEmitter, EventEmitterAsyncResource, once } = require("node:events");
const timers = require("node:timers/promises");
const als = new AsyncLocalStorage();
const seen = new Map();
const mark = (label) => seen.set(label, als.getStore() ?? "-");
const emitter = new EventEmitter();
const asyncEmitter = new EventEmitterAsyncResource({ name: "E" });
let pending;
let thenable;
als.run("create", () => {
  emitter.on("ev", () => mark("emitter listener (registered in create)"));
  asyncEmitter.on("ev", () => mark("EventEmitterAsyncResource listener (created in create)"));
  pending = new Promise((resolve) => setTimeout(() => resolve(), 5));
  pending.then(() => mark("then registered in create"));
  thenable = {
    then(resolve) {
      mark("thenable.then called");
      resolve(1);
    }
  };
});
process.on("unhandledRejection", (error) => {
  mark(`unhandledRejection handler (${error.message})`);
});
process.on("uncaughtException", (error) => {
  mark(`uncaughtException handler (${error.message})`);
});
als.run("emit", () => {
  emitter.emit("ev");
  asyncEmitter.emit("ev");
});
als.run("rejected", () => {
  Promise.reject(new Error("r1"));
});
als.run("rejected-in-then", () => {
  Promise.resolve().then(() => {
    throw new Error("r2");
  });
});
als.run("thrown", () => {
  setTimeout(() => {
    throw new Error("t1");
  }, 2);
});
als.run("s", async () => {
  queueMicrotask(() => mark("queueMicrotask"));
  process.nextTick(() => mark("nextTick"));
  setTimeout(() => mark("setTimeout"), 1);
  setImmediate(() => mark("setImmediate"));
  const interval = setInterval(() => {
    mark("setInterval");
    clearInterval(interval);
  }, 1);
  await timers.setTimeout(2);
  mark("after timers/promises setTimeout");
  await timers.setImmediate();
  mark("after timers/promises setImmediate");
  for await (const _ of timers.setInterval(1)) {
    mark("in timers/promises setInterval");
    break;
  }
  mark("after timers/promises setInterval");
});
als.run("awaiter", async () => {
  await pending;
  mark("await promise created in create");
  pending.then(() => mark("then registered in awaiter on settled promise"));
  await thenable;
  mark("after await thenable");
  await Promise.all([pending, timers.setTimeout(1)]);
  mark("after Promise.all");
  await Promise.race([timers.setTimeout(1), new Promise(() => {})]);
  mark("after Promise.race");
  await Promise.allSettled([Promise.reject(new Error("x"))]);
  mark("after Promise.allSettled");
  await Promise.any([timers.setTimeout(1)]);
  mark("after Promise.any");
  const later = once(emitter, "later");
  als.run("emitter-later", () => setTimeout(() => emitter.emit("later", 7), 1));
  const [value] = await later;
  mark(`after events.once (${value})`);
});
setTimeout(() => {
  for (const [label, store] of [...seen].sort()) console.log(`${label}: ${store}`);
}, 100);
