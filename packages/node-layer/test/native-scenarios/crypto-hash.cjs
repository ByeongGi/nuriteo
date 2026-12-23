// Digests and HMAC: published vectors, every algorithm and encoding, copy, streaming, and errors.
const crypto = require("crypto");
const { pipeline, Readable } = require("stream");

const algorithms = [
  "md5",
  "sha1",
  "sha224",
  "sha256",
  "sha384",
  "sha512",
  "sha512-224",
  "sha512-256",
  "sha3-224",
  "sha3-256",
  "sha3-384",
  "sha3-512",
  "blake2b512",
  "blake2s256",
  "md5-sha1",
  "shake128",
  "shake256",
  "ripemd160",
  "sm3"
];
const vectors = [
  "",
  "abc",
  "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
  "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
  "a".repeat(1000000)
];
for (const algorithm of algorithms) {
  for (const vector of vectors)
    console.log(algorithm, vector.length, crypto.createHash(algorithm).update(vector).digest("hex"));
}
for (const encoding of [
  "hex",
  "base64",
  "base64url",
  "latin1",
  "binary",
  "ucs2",
  "utf16le",
  "ascii",
  "utf8",
  "buffer",
  "BASE64",
  "nonsense",
  undefined
]) {
  const out = crypto.createHash("sha256").update("encoding test").digest(encoding);
  console.log(
    "digest",
    encoding,
    typeof out,
    Buffer.isBuffer(out) ? out.toString("hex") : Buffer.from(out, "latin1").toString("hex").slice(0, 64)
  );
}
for (const encoding of ["utf8", "latin1", "hex", "base64", "ucs2", "ascii", "binary", undefined]) {
  console.log("update", encoding, crypto.createHash("sha1").update("c3VyZQ==é€", encoding).digest("hex"));
}
console.log(
  "views",
  ...[
    new Uint8Array([1, 2, 3]),
    new Uint16Array([1, 2, 3]),
    new DataView(new ArrayBuffer(4)),
    Buffer.from("abcdef").subarray(2, 4),
    new Float64Array([1.5])
  ].map((view) => crypto.createHash("md5").update(view).digest("hex"))
);

const base = crypto.createHash("sha256").update("prefix ");
const copy = base.copy();
console.log("copy", base.update("one").digest("hex"), copy.update("two").digest("hex"), copy.copy === undefined);
console.log("xof copy", crypto.createHash("shake256").update("x").copy({ outputLength: 5 }).digest("hex"));
for (const outputLength of [0, 1, 16, 32, 100])
  console.log(
    "shake128 length",
    outputLength,
    crypto.createHash("shake128", { outputLength }).update("xof").digest("hex")
  );
console.log("shake256 same length", crypto.createHash("sha256", { outputLength: 32 }).update("x").digest("hex"));

console.log(
  "oneshot",
  crypto.hash("sha1", "abc"),
  crypto.hash("md5", Buffer.from("abc"), "base64"),
  crypto.hash("sha512", "abc", "buffer").length,
  crypto.hash("shake256", "abc", { outputLength: 8 }),
  crypto.hash("sha3-256", "abc", { outputEncoding: "base64url" })
);
console.log(
  "aliases",
  [
    "RSA-SHA256",
    "SHA256",
    "sha-256",
    "SHA2-256",
    "sha256WithRSAEncryption",
    "ssl3-sha1",
    "RSA-SHA512/224",
    "SHA512-256",
    "id-rsassa-pkcs1-v1_5-with-sha3-256"
  ]
    .map((name) => crypto.createHash(name).update("alias").digest("hex").slice(0, 12))
    .join(" ")
);
console.log(
  "aliases",
  [
    "RIPEMD-160",
    "RIPEMD160",
    "rmd160",
    "ripemd",
    "RSA-RIPEMD160",
    "ripemd160WithRSA",
    "SM3",
    "RSA-SM3",
    "sm3WithRSAEncryption",
    "dss1",
    "SHAKE-128",
    "BLAKE2B-512",
    "MD5-SHA1"
  ]
    .map((name) => crypto.createHash(name).update("alias").digest("hex").slice(0, 12))
    .join(" ")
);
console.log("getHashes", crypto.getHashes().join(" "));
console.log(
  "oneshot more",
  crypto.hash("ripemd160", "abc"),
  crypto.hash("SM3", "abc", "base64"),
  crypto.hash("rmd160", ""),
  crypto.hash("shake128", ""),
  crypto.hash("shake128", "x", { outputLength: 0 })
);

const rfc4231 = [
  [Buffer.alloc(20, 0x0b), Buffer.from("Hi There")],
  [Buffer.from("Jefe"), Buffer.from("what do ya want for nothing?")],
  [Buffer.alloc(20, 0xaa), Buffer.alloc(50, 0xdd)],
  [Buffer.from("0102030405060708090a0b0c0d0e0f10111213141516171819", "hex"), Buffer.alloc(50, 0xcd)],
  [Buffer.alloc(131, 0xaa), Buffer.from("Test Using Larger Than Block-Size Key - Hash Key First")],
  [
    Buffer.alloc(131, 0xaa),
    Buffer.from(
      "This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm."
    )
  ]
];
for (const algorithm of [
  "sha224",
  "sha256",
  "sha384",
  "sha512",
  "sha1",
  "md5",
  "sha3-256",
  "sha512-256",
  "blake2b512",
  "ripemd160",
  "sm3",
  "md5-sha1",
  "RSA-SHA256"
]) {
  console.log(
    "hmac",
    algorithm,
    rfc4231.map(([key, data]) => crypto.createHmac(algorithm, key).update(data).digest("hex")).join(" ")
  );
}
console.log(
  "hmac keys",
  ["", "k", new Uint8Array(200), new ArrayBuffer(3), Buffer.from("key").toString("latin1")]
    .map((key) => crypto.createHmac("sha256", key).update("data").digest("base64"))
    .join(" ")
);
console.log(
  "hmac encoding option",
  crypto.createHmac("sha1", "a2V5", { encoding: "base64" }).update("x").digest("hex")
);
const mac = crypto.createHmac("sha256", "k");
mac.update("a").update(Buffer.from("b"));
console.log("hmac twice", mac.digest("hex"), JSON.stringify(mac.digest("hex")), mac.digest().length);

const hashStream = crypto.createHash("sha512");
pipeline(Readable.from(["stream ", "of ", "chunks"]), hashStream, (error) => {
  console.log("hash stream", error, hashStream.read().toString("hex").slice(0, 32));
  const hmacStream = crypto.createHmac("sha256", "secret");
  hmacStream.end("streamed hmac");
  hmacStream.on("readable", () => {
    const out = hmacStream.read();
    if (out) console.log("hmac stream", out.toString("hex"));
  });
});

const attempt = (label, fn) => {
  try {
    console.log(label, fn());
  } catch (error) {
    console.log(label, error.name, error.code, error.message, Object.keys(error).join(","));
  }
};
attempt("unknown digest", () => crypto.createHash("sha257"));
attempt("xof length on fixed digest", () => crypto.createHash("sha256", { outputLength: 5 }));
attempt("oneshot unknown", () => crypto.hash("nope", "x"));
attempt("oneshot length", () => crypto.hash("sha1", "x", { outputLength: 3 }));
attempt("oneshot encoding", () => crypto.hash("sha1", "x", "nope"));
attempt("hmac unknown", () => crypto.createHmac("nope", "k"));
attempt("hmac xof", () => crypto.createHmac("shake256", "k"));
attempt("hmac xof digest", () => crypto.createHmac("shake128", "k").update("x").digest("hex"));
attempt("xof length on ripemd", () => crypto.createHash("ripemd160", { outputLength: 5 }));
attempt("oneshot sm3 length", () => crypto.hash("sm3", "x", { outputLength: 3 }));
attempt("hmac key type", () => crypto.createHmac("sha256", 42));
attempt("update type", () => crypto.createHash("sha1").update(42));
attempt("update after digest", () => {
  const h = crypto.createHash("sha1");
  h.digest();
  return h.update("x");
});
attempt("digest twice", () => {
  const h = crypto.createHash("sha1");
  h.digest();
  return h.digest();
});
attempt("copy after digest", () => {
  const h = crypto.createHash("sha1");
  h.digest();
  return h.copy();
});
attempt("algorithm type", () => crypto.createHash(1));
attempt("outputLength type", () => crypto.createHash("shake128", { outputLength: -1 }));
