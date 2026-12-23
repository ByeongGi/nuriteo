// Every format, level, strategy, and window option on a few inputs: output fingerprints and round trips.
const zlib = require("zlib");
const { constants: C } = zlib;

function pseudoRandom(length, seed, mask) {
  const out = Buffer.allocUnsafe(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = (x >>> 16) & mask;
  }
  return out;
}
const text = Buffer.from(
  Array.from({ length: 3000 }, (_, i) => "line " + i + " of some fairly repetitive text " + (i % 13)).join("\n")
);
const inputs = {
  empty: Buffer.alloc(0),
  one: Buffer.from("x"),
  text,
  noisy: pseudoRandom(200000, 7, 0xff),
  skewed: pseudoRandom(150000, 9, 0x0f)
};
// The gzip header's OS byte is the build host's (3 on Linux, 19 on macOS); the layer is Linux.
const linux = (gz) => {
  const b = Buffer.from(gz);
  if (b.length > 9) b[9] = 3;
  return b;
};
const print = (label, out) => console.log(label, out.length, zlib.crc32(out).toString(16));

for (const [name, input] of Object.entries(inputs)) {
  for (const level of [-1, 0, 1, 2, 4, 6, 9]) {
    for (const strategy of [C.Z_DEFAULT_STRATEGY, C.Z_FILTERED, C.Z_HUFFMAN_ONLY, C.Z_RLE, C.Z_FIXED]) {
      const opts = { level, strategy };
      const d = zlib.deflateSync(input, opts);
      const r = zlib.deflateRawSync(input, opts);
      const g = linux(zlib.gzipSync(input, opts));
      print(name + " deflate " + level + "/" + strategy, d);
      print(name + " raw " + level + "/" + strategy, r);
      print(name + " gzip " + level + "/" + strategy, g);
      if (
        !zlib.inflateSync(d).equals(input) ||
        !zlib.inflateRawSync(r).equals(input) ||
        !zlib.gunzipSync(g).equals(input) ||
        !zlib.unzipSync(g).equals(input) ||
        !zlib.unzipSync(d).equals(input)
      )
        console.log("ROUND TRIP FAILED", name, level, strategy);
    }
  }
  for (const windowBits of [9, 10, 12, 15])
    for (const memLevel of [1, 5, 9]) {
      print(name + " window " + windowBits + " mem " + memLevel, zlib.deflateSync(input, { windowBits, memLevel }));
      print(
        name + " raw window " + windowBits + " mem " + memLevel,
        zlib.deflateRawSync(input, { windowBits, memLevel, level: 9 })
      );
    }
  for (const chunkSize of [64, 1024, 100000])
    print(name + " chunk " + chunkSize, linux(zlib.gzipSync(input, { chunkSize })));
  for (const quality of [0, 1, 4, 9, 11])
    for (const mode of [C.BROTLI_MODE_GENERIC, C.BROTLI_MODE_TEXT]) {
      const b = zlib.brotliCompressSync(input, {
        params: {
          [C.BROTLI_PARAM_QUALITY]: quality,
          [C.BROTLI_PARAM_MODE]: mode,
          [C.BROTLI_PARAM_SIZE_HINT]: input.length
        }
      });
      print(name + " brotli " + quality + "/" + mode, b);
      if (!zlib.brotliDecompressSync(b).equals(input)) console.log("BROTLI ROUND TRIP FAILED", name, quality);
    }
  print(name + " brotli lgwin 10", zlib.brotliCompressSync(input, { params: { [C.BROTLI_PARAM_LGWIN]: 10 } }));
  for (const level of [-5, 1, 3, 9, 19]) {
    const z = zlib.zstdCompressSync(input, {
      params: { [C.ZSTD_c_compressionLevel]: level, [C.ZSTD_c_checksumFlag]: level > 3 ? 1 : 0 }
    });
    print(name + " zstd " + level, z);
    if (!zlib.zstdDecompressSync(z).equals(input)) console.log("ZSTD ROUND TRIP FAILED", name, level);
  }
  print(name + " zstd pledged", zlib.zstdCompressSync(input, { pledgedSrcSize: input.length }));
  print(
    name + " zstd btultra2 window 20",
    zlib.zstdCompressSync(input, { params: { [C.ZSTD_c_strategy]: C.ZSTD_btultra2, [C.ZSTD_c_windowLog]: 20 } })
  );
}

const dictionary = Buffer.from("of some fairly repetitive text line");
const withDict = zlib.deflateSync(text, { dictionary });
print("deflate dictionary", withDict);
console.log("inflate dictionary", zlib.inflateSync(withDict, { dictionary }).equals(text));
const rawDict = zlib.deflateRawSync(text, { dictionary });
print("raw dictionary", rawDict);
console.log("inflateRaw dictionary", zlib.inflateRawSync(rawDict, { dictionary }).equals(text));
print("brotli dictionary", zlib.brotliCompressSync(text, { dictionary }));
console.log(
  "brotli dictionary back",
  zlib.brotliDecompressSync(zlib.brotliCompressSync(text, { dictionary }), { dictionary }).equals(text)
);
print("zstd dictionary", zlib.zstdCompressSync(text, { dictionary }));
console.log(
  "zstd dictionary back",
  zlib.zstdDecompressSync(zlib.zstdCompressSync(text, { dictionary }), { dictionary }).equals(text)
);

const members = Buffer.concat([zlib.gzipSync("first member "), zlib.gzipSync("second member"), Buffer.alloc(10)]);
console.log("multi-member gunzip", zlib.gunzipSync(members).toString());
const info = zlib.deflateSync(text, { info: true });
console.log("info", info.buffer.length, info.engine.bytesWritten, info.engine.constructor.name);
for (const flush of [C.Z_SYNC_FLUSH, C.Z_FULL_FLUSH, C.Z_PARTIAL_FLUSH, C.Z_BLOCK]) {
  print("finishFlush " + flush, zlib.deflateSync(text.subarray(0, 5000), { finishFlush: flush }));
}
print(
  "inflate partial with Z_SYNC_FLUSH",
  zlib.inflateSync(zlib.deflateSync(text).subarray(0, 3000), { finishFlush: C.Z_SYNC_FLUSH })
);
console.log(
  "crc32 vectors",
  zlib.crc32("123456789").toString(16),
  zlib.crc32(""),
  zlib.crc32("", 0xffffffff),
  zlib.crc32(Buffer.from("abc")),
  zlib.crc32("def", zlib.crc32("abc")),
  zlib.crc32("abcdef"),
  zlib.crc32("é€"),
  zlib.crc32(new Uint16Array([1, 2, 3]))
);
console.log(
  "constants",
  Object.keys(C).length,
  C.Z_DEFAULT_CHUNK,
  C.BROTLI_MAX_QUALITY,
  C.ZSTD_CLEVEL_DEFAULT,
  Object.isFrozen(C),
  (() => {
    "use strict";
    try {
      C.Z_OK = 1;
      return "mutable";
    } catch (e) {
      return e.name;
    }
  })()
);
