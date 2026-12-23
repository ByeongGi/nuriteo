// The CSPRNG surface: shapes, ranges, validation errors, and when callbacks run.
const crypto = require("crypto");

const isRandomLooking = (buf) => buf.length < 16 || new Set(buf).size > 1;
console.log(
  "randomBytes",
  [0, 1, 16, 1000, 65536, 3 * 1024 * 1024]
    .map((n) => {
      const b = crypto.randomBytes(n);
      return b.length + ":" + Buffer.isBuffer(b) + ":" + isRandomLooking(b);
    })
    .join(" ")
);
console.log("pseudoRandomBytes", crypto.pseudoRandomBytes(8).length, crypto.prng(8).length, crypto.rng(8).length);
for (const view of [
  new Uint8Array(10),
  new Uint16Array(10),
  new Int32Array(10),
  new Float64Array(4),
  new DataView(new ArrayBuffer(12)),
  new ArrayBuffer(9),
  Buffer.alloc(20)
]) {
  const filled = crypto.randomFillSync(view);
  console.log("randomFillSync", Object.prototype.toString.call(view), filled === view, view.byteLength);
}
const partial = Buffer.alloc(32);
crypto.randomFillSync(partial, 8, 8);
console.log(
  "partial fill",
  partial.subarray(0, 8).every((b) => b === 0),
  partial.subarray(16).every((b) => b === 0),
  isRandomLooking(partial.subarray(8, 16))
);
const wide = new Uint32Array(8);
crypto.randomFillSync(wide, 2, 3);
console.log("element offsets", wide[0] === 0 && wide[1] === 0 && wide[5] === 0 && wide[7] === 0);

const ints = Array.from({ length: 2000 }, () => crypto.randomInt(10));
console.log(
  "randomInt",
  ints.every((n) => Number.isInteger(n) && n >= 0 && n < 10),
  new Set(ints).size === 10,
  crypto.randomInt(-5, -4),
  crypto.randomInt(2 ** 48 - 2, 2 ** 48 - 1)
);
console.log(
  "randomUUID",
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(crypto.randomUUID()),
  crypto.randomUUID({ disableEntropyCache: true }).length,
  new Set(Array.from({ length: 300 }, () => crypto.randomUUID())).size
);
console.log(
  "webcrypto",
  typeof globalThis.crypto,
  globalThis.crypto === crypto.webcrypto,
  crypto.getRandomValues(new Uint8Array(8)).length,
  globalThis.crypto.getRandomValues(new Int16Array(4)).length,
  globalThis.crypto.randomUUID().length
);
console.log(
  "timingSafeEqual",
  crypto.timingSafeEqual(Buffer.from("abc"), Buffer.from("abc")),
  crypto.timingSafeEqual(Buffer.from("abc"), Buffer.from("abd")),
  crypto.timingSafeEqual(new Uint8Array([1, 2]), new Uint16Array([0x0201])),
  crypto.timingSafeEqual(new ArrayBuffer(2), new ArrayBuffer(2))
);

const attempt = (label, fn) => {
  try {
    console.log(label, fn());
  } catch (error) {
    console.log(label, error.name, error.code, error.message);
  }
};
attempt("randomBytes size", () => crypto.randomBytes(-1));
attempt("randomBytes type", () => crypto.randomBytes("8"));
attempt("randomFillSync type", () => crypto.randomFillSync("x"));
attempt("randomFillSync offset", () => crypto.randomFillSync(Buffer.alloc(4), 5));
attempt("randomFillSync size", () => crypto.randomFillSync(Buffer.alloc(4), 0, 5));
attempt("randomInt range", () => crypto.randomInt(5, 5));
attempt("randomInt unsafe", () => crypto.randomInt(0, 2 ** 48 + 1));
attempt("randomInt type", () => crypto.randomInt(1.5));
attempt("randomUUID options", () => crypto.randomUUID({ disableEntropyCache: 1 }));
attempt("getRandomValues quota", () => crypto.getRandomValues(new Uint8Array(65537)));
attempt("getRandomValues float", () => crypto.getRandomValues(new Float32Array(2)));
attempt("timingSafeEqual length", () => crypto.timingSafeEqual(Buffer.from("a"), Buffer.from("ab")));
attempt("timingSafeEqual type", () => crypto.timingSafeEqual("a", Buffer.from("a")));

const order = [];
crypto.randomBytes(32, (error, buf) => order.push("randomBytes " + error + " " + buf.length));
crypto.randomFill(new Uint32Array(4), (error, arr) => order.push("randomFill " + error + " " + arr.length));
crypto.randomFill(Buffer.alloc(10), 2, (error, buf) => order.push("randomFill offset " + error + " " + buf.length));
crypto.randomInt(100, (error, n) => order.push("randomInt " + error + " " + (n < 100)));
crypto.randomBytes(0, (error, buf) => order.push("randomBytes zero " + error + " " + buf.length));
order.push("sync");
process.nextTick(() => order.push("tick"));
setTimeout(() => console.log("order", order[0], order[1], order.slice(2).sort().join(" | ")), 10);
