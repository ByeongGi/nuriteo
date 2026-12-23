// Corrupt, truncated, and mismatched input, and invalid options: the error each one raises.
const zlib = require("zlib");
const { constants: C } = zlib;

const text = Buffer.from("some text to compress ".repeat(500));
const show = (label, error) => console.log(label, error.name, error.code, error.errno, error.message);
const sync = (label, fn) => {
  try {
    const out = fn();
    console.log(label, "ok", out.length);
  } catch (error) {
    show(label, error);
  }
};

sync("gunzip garbage", () => zlib.gunzipSync(Buffer.from("definitely not gzip data")));
sync("inflate garbage", () => zlib.inflateSync(Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0x00])));
sync("inflateRaw garbage", () => zlib.inflateRawSync(Buffer.from([0xff, 0xff, 0xff])));
sync("inflate truncated", () => zlib.inflateSync(zlib.deflateSync(text).subarray(0, 20)));
sync("gunzip truncated", () => zlib.gunzipSync(zlib.gzipSync(text).subarray(0, 30)));
const badCrc = zlib.gzipSync(text);
badCrc[badCrc.length - 6] ^= 0xff;
sync("gunzip bad crc", () => zlib.gunzipSync(badCrc));
sync("gunzip trailing garbage", () => zlib.gunzipSync(Buffer.concat([zlib.gzipSync("x"), Buffer.from("trailing")])));
sync("gunzip trailing zeros", () => zlib.gunzipSync(Buffer.concat([zlib.gzipSync("x"), Buffer.alloc(5)])));
sync("inflate trailing data", () => zlib.inflateSync(Buffer.concat([zlib.deflateSync("x"), Buffer.from("more")])));
sync("unzip non-zlib", () => zlib.unzipSync(Buffer.from("plain")));
sync("inflate missing dictionary", () => zlib.inflateSync(zlib.deflateSync(text, { dictionary: Buffer.from("dict") })));
sync("inflate bad dictionary", () =>
  zlib.inflateSync(zlib.deflateSync(text, { dictionary: Buffer.from("dict") }), { dictionary: Buffer.from("other") })
);
sync("inflateRaw bad dictionary", () =>
  zlib.inflateRawSync(zlib.deflateRawSync(text, { dictionary: Buffer.from("dict") }), {
    dictionary: Buffer.from("other")
  })
);
sync("brotli garbage", () => zlib.brotliDecompressSync(Buffer.from("not brotli at all, really not")));
sync("brotli truncated", () => zlib.brotliDecompressSync(zlib.brotliCompressSync(text).subarray(0, 10)));
sync("zstd garbage", () => zlib.zstdDecompressSync(Buffer.from("not zstd data at all")));
sync("zstd truncated", () => zlib.zstdDecompressSync(zlib.zstdCompressSync(text).subarray(0, 12)));
const badZstd = zlib.zstdCompressSync(text, { params: { [C.ZSTD_c_checksumFlag]: 1 } });
badZstd[badZstd.length - 1] ^= 0xff;
sync("zstd bad checksum", () => zlib.zstdDecompressSync(badZstd));
sync("maxOutputLength", () => zlib.inflateSync(zlib.deflateSync(text), { maxOutputLength: 100 }));
sync("rejectGarbageAfterEnd", () =>
  zlib.gunzipSync(Buffer.concat([zlib.gzipSync("x"), Buffer.from("junk")]), { rejectGarbageAfterEnd: true })
);

for (const [label, options] of [
  ["level", { level: 10 }],
  ["windowBits", { windowBits: 7 }],
  ["memLevel", { memLevel: 0 }],
  ["strategy", { strategy: 5 }],
  ["chunkSize", { chunkSize: 10 }],
  ["flush", { flush: 9 }],
  ["dictionary type", { dictionary: "string" }],
  ["gzip windowBits 8", { windowBits: 8 }]
]) {
  sync("option " + label, () => zlib.gzipSync(text, options));
}
sync("deflateRaw windowBits 8", () => zlib.deflateRawSync(text, { windowBits: 8 }));
sync("brotli bad param key", () => zlib.brotliCompressSync(text, { params: { 9999: 1 } }));
sync("brotli bad param value", () => zlib.brotliCompressSync(text, { params: { [C.BROTLI_PARAM_QUALITY]: 99 } }));
sync("brotli param type", () => zlib.brotliCompressSync(text, { params: { [C.BROTLI_PARAM_QUALITY]: "x" } }));
sync("zstd bad param key", () => zlib.zstdCompressSync(text, { params: { 9999: 1 } }));
sync("zstd bad param value", () => zlib.zstdCompressSync(text, { params: { [C.ZSTD_c_windowLog]: 99 } }));
sync("zstd negative pledged", () => zlib.zstdCompressSync(text, { pledgedSrcSize: -1 }));
sync("zstd wrong pledged", () => zlib.zstdCompressSync(text, { pledgedSrcSize: 5 }));
sync("input type", () => zlib.gzipSync(42));
sync("crc32 type", () => zlib.crc32(42));
sync("crc32 value type", () => zlib.crc32("x", -1));

zlib.gunzip(Buffer.from("async garbage here"), (error) => show("async gunzip", error));
zlib.inflate(zlib.deflateSync(text).subarray(0, 40), (error, out) =>
  error ? show("async truncated", error) : console.log("async truncated ok", out.length)
);
zlib.brotliDecompress(Buffer.from("async brotli garbage"), (error) => show("async brotli", error));
zlib.zstdDecompress(Buffer.from("async zstd garbage!!"), (error) => show("async zstd", error));
const stream = zlib.createGunzip();
stream.on("error", (error) => {
  show("stream error", error);
  console.log("closed after error", stream._closed, stream.destroyed);
});
stream.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00]));
stream.end(Buffer.from("junk junk junk junk"));
const ended = zlib.createDeflate();
ended.end("x");
ended.on("finish", () => ended.write("after end", (error) => show("write after end", error)));
ended.on("error", () => {});
ended.resume();
const closed = zlib.createInflate();
closed.close(() => console.log("close callback"));
