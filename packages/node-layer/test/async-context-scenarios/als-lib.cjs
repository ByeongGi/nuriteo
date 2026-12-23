const { AsyncLocalStorage } = require("node:async_hooks");
const { Readable, Writable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { on, EventEmitter } = require("node:events");
const fsp = require("node:fs/promises");
const als = new AsyncLocalStorage();
const seen = new Set();
const mark = (label) => seen.add(`${label}: ${als.getStore() ?? "-"}`);
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const file = `${__dirname}/lib-data.txt`;
require("node:fs").writeFileSync(file, "x".repeat(100));
async function job(tag, ms) {
  await tick(ms);
  await pipeline(
    Readable.from(["a", "b"]),
    async function* (source) {
      for await (const chunk of source) {
        mark(`${tag} pipeline generator`);
        await tick(ms);
        yield chunk;
      }
    },
    new Writable({
      write(chunk, encoding, callback) {
        mark(`${tag} pipeline writable`);
        callback();
      }
    })
  );
  mark(`${tag} after pipeline`);
  const mapped = await Readable.from([1, 2])
    .map(async (n) => {
      mark(`${tag} Readable.map fn`);
      await tick(ms);
      return n;
    })
    .toArray();
  mark(`${tag} after map ${mapped.join(",")}`);
  await Readable.from([1]).forEach(async () => {
    await tick(ms);
    mark(`${tag} Readable.forEach fn`);
  });
  const emitter = new EventEmitter();
  setTimeout(() => {
    emitter.emit("x", 1);
    emitter.emit("x", 2);
  }, ms);
  for await (const [value] of on(emitter, "x")) {
    mark(`${tag} events.on body`);
    if (value === 2) break;
  }
  const handle = await fsp.open(file);
  for await (const _line of handle.readLines()) {
    mark(`${tag} readLines body`);
    break;
  }
  await handle.close();
  mark(`${tag} after FileHandle`);
  const web = new ReadableStream({
    async pull(controller) {
      await tick(ms);
      mark(`${tag} ReadableStream pull`);
      controller.enqueue(1);
      controller.close();
    }
  });
  for await (const _ of web) mark(`${tag} web stream body`);
  await new Promise((resolve) =>
    new Transform({
      transform(chunk, e, cb) {
        mark(`${tag} Transform transform`);
        cb(null, chunk);
      }
    })
      .on("data", () => {})
      .on("finish", resolve)
      .end("z")
  );
}
Promise.all([als.run("a", () => job("a", 3)), als.run("b", () => job("b", 1))]).then(() => {
  for (const line of [...seen].sort()) console.log(line);
});
