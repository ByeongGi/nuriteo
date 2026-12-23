// crypto.subtle AES-GCM, AES-CBC, and AES-CTR on both sides of the size from which the layer runs an
// async job in the engine's SubtleCrypto: outputs as digests, round trips, and the errors Node gives
// for bad tags, bad padding, counters that wrap or run out, bad parameters, and shared memory.
const crypto = require("crypto");
const { subtle } = crypto.webcrypto;

let x = 88172645;
const bytes = (n) => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
};
const digest = (buffer) => crypto.createHash("sha256").update(new Uint8Array(buffer)).digest("hex").slice(0, 24);
const failure = (error) =>
  `${error.name}: ${error.message}${error.code ? ` [${error.code}]` : ""}${error.cause ? ` cause ${error.cause.message}` : ""}`;
const show = async (label, run) => {
  try {
    const out = await run();
    console.log(label, out.byteLength, digest(out));
    return out;
  } catch (error) {
    console.log(label, failure(error));
    return undefined;
  }
};

// Every threshold this layer has tried, each with its neighbours, and sizes well past it.
const SIZES = [
  0,
  1,
  15,
  16,
  17,
  1023,
  1024,
  1025,
  4095,
  4096,
  4097,
  8191,
  8192,
  8193,
  16383,
  16384,
  16385,
  32768,
  65535,
  65536,
  65537,
  131072,
  262147,
  1 << 20
];
const keyBytes = { 128: bytes(16), 192: bytes(24), 256: bytes(32) };
const imported = async (name, bits, usages) => subtle.importKey("raw", keyBytes[bits], name, false, usages);

(async () => {
  const data = bytes(1 << 20);
  const iv16 = bytes(16);
  const iv12 = iv16.subarray(0, 12);
  const aad = bytes(37);

  // GCM: every size and key length, then every tag length and additionalData form on each side.
  for (const bits of [128, 192, 256]) {
    const key = await imported("AES-GCM", bits, ["encrypt", "decrypt"]);
    for (const size of SIZES) {
      const params = { name: "AES-GCM", iv: iv12, additionalData: aad };
      const sealed = await show(`gcm ${bits} ${size}`, () => subtle.encrypt(params, key, data.subarray(0, size)));
      const opened = await subtle.decrypt(params, key, sealed);
      console.log("  open", Buffer.from(opened).equals(Buffer.from(data.subarray(0, size))));
    }
  }
  const gcm = await imported("AES-GCM", 256, ["encrypt", "decrypt"]);
  for (const size of [1024, 4095, 4096, 65536, 262147]) {
    for (const tagLength of [32, 64, 96, 104, 112, 120, 128]) {
      for (const [form, extra] of [
        ["none", {}],
        ["empty", { additionalData: new Uint8Array(0) }],
        ["buffer", { additionalData: aad.buffer.slice(0, 5) }],
        ["view", { additionalData: aad.subarray(3) }]
      ]) {
        const params = { name: "AES-GCM", iv: tagLength === 128 ? iv16 : iv12, tagLength, ...extra };
        const sealed = await show(`gcm tag ${tagLength} aad ${form} ${size}`, () =>
          subtle.encrypt(params, gcm, data.subarray(0, size))
        );
        await show("  open", () => subtle.decrypt(params, gcm, sealed));
        const bad = new Uint8Array(sealed);
        bad[bad.length - 1] ^= 1;
        await show("  bad tag", () => subtle.decrypt(params, gcm, bad));
        bad[bad.length - 1] ^= 1;
        bad[0] ^= 0x80;
        await show("  bad data", () => subtle.decrypt(params, gcm, bad));
        await show("  wrong aad", () =>
          subtle.decrypt({ ...params, additionalData: new Uint8Array([1]) }, gcm, sealed)
        );
      }
    }
  }
  for (const [label, params] of [
    ["iv 0", { iv: new Uint8Array(0) }],
    ["iv 11", { iv: iv16.subarray(0, 11) }],
    ["iv 1024", { iv: data.subarray(0, 1024) }],
    ["tag 0", { iv: iv12, tagLength: 0 }],
    ["tag 33", { iv: iv12, tagLength: 33 }],
    ["tag 136", { iv: iv12, tagLength: 136 }]
  ]) {
    await show(`gcm ${label}`, () => subtle.encrypt({ name: "AES-GCM", ...params }, gcm, data.subarray(0, 70000)));
  }
  for (const size of [0, 3, 15, 16])
    await show(`gcm open short ${size}`, () =>
      subtle.decrypt({ name: "AES-GCM", iv: iv12 }, gcm, data.subarray(0, size))
    );

  // CBC: every size and key length, padding errors and ragged lengths on decrypt.
  for (const bits of [128, 192, 256]) {
    const key = await imported("AES-CBC", bits, ["encrypt", "decrypt"]);
    for (const size of SIZES) {
      const params = { name: "AES-CBC", iv: iv16 };
      const sealed = await show(`cbc ${bits} ${size}`, () => subtle.encrypt(params, key, data.subarray(0, size)));
      await show("  open", () => subtle.decrypt(params, key, sealed));
      if (sealed.byteLength > 16) {
        const bad = new Uint8Array(sealed);
        bad[bad.length - 17] ^= 0x5a;
        await show("  bad padding", () => subtle.decrypt(params, key, bad));
        await show("  ragged", () =>
          subtle.decrypt(params, key, new Uint8Array(sealed).subarray(0, sealed.byteLength - 3))
        );
        await show("  no padding block", () =>
          subtle.decrypt(params, key, new Uint8Array(sealed).subarray(0, sealed.byteLength - 16))
        );
      }
    }
  }
  const cbc = await imported("AES-CBC", 256, ["encrypt", "decrypt"]);
  await show("cbc iv 15", () =>
    subtle.encrypt({ name: "AES-CBC", iv: iv16.subarray(0, 15) }, cbc, data.subarray(0, 70000))
  );
  await show("cbc open 0", () => subtle.decrypt({ name: "AES-CBC", iv: iv16 }, cbc, new Uint8Array(0)));

  // CTR: every size and key length; counter lengths whose counter wraps inside the input (Node
  // restarts it from zero) or runs out of values (Node refuses).
  for (const bits of [128, 192, 256]) {
    const key = await imported("AES-CTR", bits, ["encrypt", "decrypt"]);
    for (const size of SIZES) {
      const params = { name: "AES-CTR", counter: iv16, length: 64 };
      const sealed = await show(`ctr ${bits} ${size}`, () => subtle.encrypt(params, key, data.subarray(0, size)));
      await show("  open", () => subtle.decrypt(params, key, sealed));
    }
  }
  const ctr = await imported("AES-CTR", 256, ["encrypt", "decrypt"]);
  const nearEnd = (fromEnd) => {
    const counter = new Uint8Array(iv16);
    counter.fill(0xff, 8);
    counter[15] = 0xff - fromEnd;
    return counter;
  };
  for (const length of [1, 8, 9, 12, 13, 16, 20, 32, 64, 127, 128]) {
    for (const [label, counter] of [
      ["zero", new Uint8Array(16)],
      ["iv", iv16],
      ["near end", nearEnd(2)],
      ["at end", nearEnd(0)],
      ["all ones", new Uint8Array(16).fill(0xff)]
    ]) {
      for (const size of [4095, 4096, 4097, 65536, 65537]) {
        const params = { name: "AES-CTR", counter, length };
        const sealed = await show(`ctr length ${length} ${label} ${size}`, () =>
          subtle.encrypt(params, ctr, data.subarray(0, size))
        );
        if (sealed !== undefined) {
          const opened = await subtle.decrypt(params, ctr, sealed);
          console.log("  open", Buffer.from(opened).equals(Buffer.from(data.subarray(0, size))));
        }
      }
    }
  }
  for (const [label, params] of [
    ["length 0", { counter: iv16, length: 0 }],
    ["length 129", { counter: iv16, length: 129 }],
    ["counter 15", { counter: iv16.subarray(0, 15), length: 64 }]
  ]) {
    await show(`ctr ${label}`, () => subtle.encrypt({ name: "AES-CTR", ...params }, ctr, data.subarray(0, 70000)));
  }

  // Shared memory, detached-looking offsets, and many jobs in flight at once.
  const shared = new Uint8Array(new SharedArrayBuffer(70000));
  shared.set(data.subarray(0, 70000));
  await show("gcm shared data", () => subtle.encrypt({ name: "AES-GCM", iv: iv12 }, gcm, shared));
  await show("gcm shared iv", () =>
    subtle.encrypt({ name: "AES-GCM", iv: shared.subarray(0, 12) }, gcm, data.subarray(0, 70000))
  );
  await show("ctr offset view", () =>
    subtle.encrypt({ name: "AES-CTR", counter: iv16, length: 128 }, ctr, data.subarray(7, 70007))
  );
  const flights = SIZES.flatMap((size) => [
    subtle.encrypt({ name: "AES-GCM", iv: iv12 }, gcm, data.subarray(0, size)),
    subtle.encrypt({ name: "AES-CBC", iv: iv16 }, cbc, data.subarray(0, size)),
    subtle.encrypt({ name: "AES-CTR", counter: iv16, length: 128 }, ctr, data.subarray(0, size))
  ]);
  const settled = await Promise.allSettled(flights);
  console.log(
    "in flight",
    digest(
      Buffer.concat(
        settled.map((one) => (one.status === "fulfilled" ? Buffer.from(one.value) : Buffer.from(failure(one.reason))))
      )
    )
  );
  console.log("done");
})();
