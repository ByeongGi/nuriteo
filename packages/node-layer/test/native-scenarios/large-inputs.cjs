// 50 MiB through gzip, gunzip, and the digests, whole and streamed.
const zlib = require("zlib");
const crypto = require("crypto");
const { pipeline, Readable, Writable } = require("stream");

const SIZE = 50 * 1024 * 1024;
const input = Buffer.allocUnsafe(SIZE);
let x = 2463534242;
for (let i = 0; i < SIZE; i += 4) {
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  input.writeUInt32LE((x >>> 0) & 0x3f3f3f3f, i);
}
const linux = (gz) => {
  const b = Buffer.from(gz);
  b[9] = 3;
  return b;
};
const gz = linux(zlib.gzipSync(input));
console.log("gzip", gz.length, crypto.createHash("sha256").update(gz).digest("hex"));
console.log("gunzip", zlib.gunzipSync(gz).equals(input));
const fast = zlib.deflateRawSync(input, { level: 1 });
console.log("deflateRaw level 1", fast.length, zlib.crc32(fast).toString(16), zlib.inflateRawSync(fast).length);
console.log("sha512", crypto.createHash("sha512").update(input).digest("hex"));
console.log("sha1 md5 sha256", crypto.hash("sha1", input), crypto.hash("md5", input), crypto.hash("sha256", input));
console.log("hmac-sha512", crypto.createHmac("sha512", "key").update(input).digest("base64"));
console.log("crc32", zlib.crc32(input).toString(16));

const chunks = function* () {
  for (let i = 0; i < SIZE; i += 1 << 20) yield input.subarray(i, i + (1 << 20));
};
const hash = crypto.createHash("sha512");
let crc = 0;
let total = 0;
pipeline(
  Readable.from(chunks()),
  zlib.createGzip({ level: 6 }),
  zlib.createGunzip(),
  new Writable({
    write(chunk, _enc, cb) {
      hash.update(chunk);
      crc = zlib.crc32(chunk, crc);
      total += chunk.length;
      cb();
    }
  }),
  (error) => console.log("streamed", error, total, crc === zlib.crc32(input), hash.digest("hex").slice(0, 32))
);
