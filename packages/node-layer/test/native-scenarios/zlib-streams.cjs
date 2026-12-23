// Streams: backpressure from a slow reader, flush and params mid-stream, reset, async convenience
// methods, and the order of events around them.
const zlib = require("zlib");
const { pipeline, Readable, Writable, PassThrough } = require("stream");
const { promisify } = require("util");
const { constants: C } = zlib;

const text = Buffer.from(
  Array.from({ length: 40000 }, (_, i) => "row " + i + " value " + ((i * 7919) % 1000)).join("\n")
);
const linux = (gz) => {
  const b = Buffer.from(gz);
  if (b.length > 9) b[9] = 3;
  return b;
};
const fingerprint = (buf) => buf.length + ":" + zlib.crc32(buf).toString(16);
const order = [];

function slowSink(label, done) {
  const parts = [];
  let writes = 0;
  return new Writable({
    highWaterMark: 512,
    write(chunk, _enc, cb) {
      parts.push(chunk);
      writes++;
      setImmediate(cb);
    },
    final(cb) {
      done(label, Buffer.concat(parts), writes);
      cb();
    }
  });
}

const source = () =>
  Readable.from(
    (function* () {
      for (let i = 0; i < text.length; i += 7000) yield text.subarray(i, i + 7000);
    })(),
    { objectMode: false }
  );

async function main() {
  await promisify(pipeline)(
    source(),
    zlib.createGzip({ level: 6, chunkSize: 1024 }),
    zlib.createGunzip({ chunkSize: 2048 }),
    slowSink("gzip-gunzip", (label, out, writes) => console.log(label, out.equals(text), writes > 10))
  );
  await promisify(pipeline)(
    source(),
    zlib.createDeflate(),
    slowSink("deflate", (label, out) => console.log(label, fingerprint(out)))
  );
  await promisify(pipeline)(
    source(),
    zlib.createBrotliCompress({ chunkSize: 4096 }),
    zlib.createBrotliDecompress(),
    slowSink("brotli", (label, out) => console.log(label, out.equals(text)))
  );
  await promisify(pipeline)(
    source(),
    zlib.createZstdCompress(),
    zlib.createZstdDecompress({ chunkSize: 512 }),
    slowSink("zstd", (label, out) => console.log(label, out.equals(text)))
  );

  const paused = zlib.createInflate({ chunkSize: 256 });
  const inflated = [];
  paused.on("data", (chunk) => {
    inflated.push(chunk.length);
    paused.pause();
    setTimeout(() => paused.resume(), 0);
  });
  await new Promise((resolve) => {
    paused.on("end", resolve);
    paused.end(zlib.deflateSync(text.subarray(0, 20000)));
  });
  console.log(
    "paused inflate chunks",
    inflated.length,
    inflated.reduce((a, b) => a + b, 0)
  );

  const flushed = [];
  const deflate = zlib.createDeflate();
  deflate.on("data", (chunk) => flushed.push(chunk));
  deflate.write("hello ");
  await new Promise((resolve) => deflate.flush(C.Z_SYNC_FLUSH, resolve));
  console.log("after sync flush", fingerprint(Buffer.concat(flushed)));
  deflate.write("world ");
  await new Promise((resolve) => deflate.flush(resolve));
  console.log("after full flush", fingerprint(Buffer.concat(flushed)));
  await new Promise((resolve) => deflate.params(9, C.Z_FILTERED, resolve));
  deflate.write(text.subarray(0, 5000));
  await new Promise((resolve) => {
    deflate.on("end", resolve);
    deflate.end();
  });
  const whole = Buffer.concat(flushed);
  console.log("flush and params stream", fingerprint(whole), zlib.inflateSync(whole).length);

  const resettable = zlib.createDeflate();
  const first = [];
  resettable.on("data", (chunk) => first.push(chunk));
  resettable.write("discarded");
  try {
    resettable.reset();
  } catch (error) {
    console.log("reset during write", error.message);
  }
  await new Promise((resolve) => resettable.write("", resolve));
  resettable.reset();
  await new Promise((resolve) => {
    resettable.on("end", resolve);
    resettable.end("kept");
  });
  console.log("reset", fingerprint(Buffer.concat(first)));

  for (const [name, compress, decompress] of [
    ["gzip", zlib.gzip, zlib.gunzip],
    ["deflateRaw", zlib.deflateRaw, zlib.inflateRaw],
    ["brotli", zlib.brotliCompress, zlib.brotliDecompress],
    ["zstd", zlib.zstdCompress, zlib.zstdDecompress]
  ]) {
    const packed = await promisify(compress)(text);
    const back = await promisify(decompress)(packed);
    console.log("async", name, fingerprint(name === "gzip" ? linux(packed) : packed), back.equals(text));
  }

  zlib.deflate("ordered", () => order.push("deflate callback"));
  setImmediate(() => order.push("immediate"));
  process.nextTick(() => order.push("tick"));
  Promise.resolve().then(() => order.push("promise"));
  order.push("sync");
  await new Promise((resolve) => setTimeout(resolve, 20));
  console.log("order", order.slice(0, 3).join(","), order.slice(3).sort().join(","));

  const tee = new PassThrough();
  const gz = tee.pipe(zlib.createGzip());
  const outs = [];
  gz.on("data", (c) => outs.push(c));
  gz.on("end", () => console.log("pipe from passthrough", fingerprint(linux(Buffer.concat(outs)))));
  for (let i = 0; i < 50; i++) tee.write("chunk " + i + " ");
  tee.end();
  await new Promise((resolve) => gz.on("close", resolve));
  console.log("bytesWritten", gz.bytesWritten, gz._closed);
}
main().catch((error) => {
  console.log("FAILED", error);
  process.exitCode = 1;
});
