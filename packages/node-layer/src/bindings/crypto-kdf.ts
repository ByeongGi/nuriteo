// internalBinding('crypto'), key derivation and primes: PBKDF2Job, ScryptJob, HKDFJob,
// RandomPrimeJob, CheckPrimeJob, and Argon2Job as src/crypto/crypto_{pbkdf2,scrypt,hkdf,random,argon2}.cc
// define them in Node v26.15.1, over OpenSSL in node-native.wasm. Async and WebCrypto jobs run on a
// later turn of the loop. WebCrypto's deriveBits passes PBKDF2Job, HKDFJob, and Argon2Job the base
// key's KeyObjectHandle where the other callers pass bytes.
import type { Runtime } from "../runtime.ts";
import { NODE_CRYPTO_ERROR, throwJobFailure } from "./crypto-failure.ts";
import { jobMode, runJob } from "./crypto-job.ts";
import { nodeError } from "./openssl.ts";
import type { OpenSSL } from "./openssl.ts";

export type KdfDeps = {
  /** ArrayBufferOrViewContents: a buffer source's bytes, copied. */
  readonly bufferBytes: (value: unknown) => Uint8Array;
  /** A secret KeyObjectHandle's bytes. */
  readonly secretOf: (handle: unknown) => Uint8Array;
  readonly isBufferSource: (value: unknown) => boolean;
};

const INT_MAX = 0x7fffffff;

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}
const isInt32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= -0x80000000 && value <= INT_MAX;
const isUint32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export function kdfMembers(rt: Runtime, openssl: OpenSSL, deps: KdfDeps): Record<string, unknown> {
  /** Digest::FromName, throwing ERR_CRYPTO_INVALID_DIGEST "Invalid digest: <name>" as AdditionalConfig does. */
  const digest = (name: unknown): number => {
    const md = openssl.scoped((a) => openssl.call("oc_digest_by_name", a.string(String(name))));
    if (md === 0) throw nodeError("ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${String(name)}`);
    return md;
  };
  /** A DeriveBits result: the output as an ArrayBuffer, or the captured errors and then `inserted`'s NodeCryptoError. */
  const derived = (ok: number, inserted?: string): ArrayBuffer => {
    if (ok === 0) throwJobFailure(openssl, inserted);
    return openssl.takeOut().buffer as ArrayBuffer;
  };
  /** A KeyObjectHandle's secret (KeyObjectData::addRef) or a copy of a buffer source's bytes, refused past INT_MAX. */
  const passOrKey = (value: unknown, what: string): Uint8Array =>
    deps.isBufferSource(value) ? sized(deps.bufferBytes(value), what) : deps.secretOf(value).slice();
  const sized = (bytes: Uint8Array, what: string): Uint8Array => {
    if (bytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", `${what} is too large`);
    return bytes.slice();
  };

  class PBKDF2Job {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => ArrayBuffer;
    /** (mode, pass or KeyObjectHandle, salt, iterations, length in bytes, digest name). */
    constructor(
      mode: unknown,
      pass: unknown,
      salt: unknown,
      iterations: unknown,
      length: unknown,
      digestName: unknown
    ) {
      this.#mode = jobMode(mode);
      const passBytes = passOrKey(pass, "pass");
      const saltBytes = sized(deps.bufferBytes(salt), "salt");
      check(isInt32(iterations) && isInt32(length) && typeof digestName === "string", "PBKDF2Job arguments");
      if (iterations < 0) throw nodeError("ERR_OUT_OF_RANGE", `iterations must be <= ${INT_MAX}`);
      if (length < 0) throw nodeError("ERR_OUT_OF_RANGE", `length must be <= ${INT_MAX}`);
      const md = digest(digestName);
      this.#work = () =>
        derived(
          openssl.scoped((a) =>
            openssl.call(
              "oc_pbkdf2",
              md,
              a.bytes(passBytes),
              passBytes.byteLength,
              a.bytes(saltBytes),
              saltBytes.byteLength,
              iterations,
              length
            )
          ),
          NODE_CRYPTO_ERROR.pbkdf2
        );
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  class ScryptJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => ArrayBuffer;
    constructor(
      mode: unknown,
      pass: unknown,
      salt: unknown,
      N: unknown,
      r: unknown,
      p: unknown,
      maxmem: unknown,
      length: unknown
    ) {
      this.#mode = jobMode(mode);
      const passBytes = sized(deps.bufferBytes(pass), "pass");
      const saltBytes = sized(deps.bufferBytes(salt), "salt");
      check(
        isUint32(N) && isUint32(r) && isUint32(p) && typeof maxmem === "number" && isInt32(length) && length >= 0,
        "ScryptJob arguments"
      );
      const mem = Math.trunc(maxmem);
      if (openssl.call("oc_scrypt_check", N, r, p, mem) === 0) openssl.fail();
      this.#work = () =>
        derived(
          openssl.scoped((a) =>
            openssl.call(
              "oc_scrypt",
              a.bytes(passBytes),
              passBytes.byteLength,
              a.bytes(saltBytes),
              saltBytes.byteLength,
              N,
              r,
              p,
              mem,
              length
            )
          ),
          NODE_CRYPTO_ERROR.scrypt
        );
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  class HKDFJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => ArrayBuffer;
    /** (mode, hash, KeyObjectHandle or key bytes, salt, info, length in bytes). */
    constructor(mode: unknown, hash: unknown, key: unknown, salt: unknown, info: unknown, length: unknown) {
      this.#mode = jobMode(mode);
      check(typeof hash === "string" && isUint32(length), "HKDFJob arguments");
      const md = digest(hash);
      const keyBytes = deps.isBufferSource(key) ? deps.bufferBytes(key) : deps.secretOf(key).slice();
      if (keyBytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "key is too big");
      const saltBytes = deps.bufferBytes(salt);
      const infoBytes = deps.bufferBytes(info);
      if (saltBytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "salt is too big");
      if (infoBytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "info is too big");
      const saltCopy = saltBytes.slice();
      const infoCopy = infoBytes.slice();
      if (openssl.call("oc_hkdf_check", md, length) === 0) throw nodeError("ERR_CRYPTO_INVALID_KEYLEN");
      const keyCopy = keyBytes.slice();
      this.#work = () =>
        derived(
          openssl.scoped((a) =>
            openssl.call(
              "oc_hkdf",
              md,
              a.bytes(keyCopy),
              keyCopy.byteLength,
              a.bytes(infoCopy),
              infoCopy.byteLength,
              a.bytes(saltCopy),
              saltCopy.byteLength,
              length
            )
          ),
          NODE_CRYPTO_ERROR.hkdf
        );
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  class RandomPrimeJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => ArrayBuffer;
    constructor(mode: unknown, size: unknown, safe: unknown, add: unknown, rem: unknown) {
      this.#mode = jobMode(mode);
      check(isUint32(size) && size > 0 && typeof safe === "boolean", "RandomPrimeJob arguments");
      const addBytes = add === undefined ? undefined : deps.bufferBytes(add).slice();
      const remBytes = rem === undefined ? undefined : deps.bufferBytes(rem).slice();
      const generate = (): number =>
        openssl.scoped((a) =>
          openssl.call(
            "oc_random_prime",
            size,
            safe ? 1 : 0,
            addBytes === undefined ? 0 : a.bytes(addBytes),
            addBytes === undefined ? -1 : addBytes.byteLength,
            remBytes === undefined ? 0 : a.bytes(remBytes),
            remBytes === undefined ? -1 : remBytes.byteLength
          )
        );
      // RandomPrimeTraits::AdditionalConfig's checks, before any work.
      const toBigInt = (bytes: Uint8Array): bigint => bytes.reduce((value, byte) => (value << 8n) | BigInt(byte), 0n);
      if (addBytes !== undefined) {
        const addValue = toBigInt(addBytes);
        if (addValue.toString(2).length > size && addValue !== 0n)
          throw nodeError("ERR_OUT_OF_RANGE", "invalid options.add");
        if (remBytes !== undefined && addValue <= toBigInt(remBytes))
          throw nodeError("ERR_OUT_OF_RANGE", "invalid options.rem");
      }
      this.#work = () => {
        const ok = generate();
        if (ok === -1) openssl.fail();
        return derived(ok);
      };
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  class CheckPrimeJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => boolean;
    constructor(mode: unknown, candidate: unknown, checks: unknown) {
      this.#mode = jobMode(mode);
      const bytes = deps.bufferBytes(candidate).slice();
      check(isInt32(checks) && checks >= 0, "CheckPrimeJob arguments");
      this.#work = () => {
        const answer = openssl.scoped((a) => openssl.call("oc_check_prime", a.bytes(bytes), bytes.byteLength, checks));
        if (answer === -1) throwJobFailure(openssl);
        return answer === 1;
      };
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  class Argon2Job {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => ArrayBuffer;
    /** (mode, pass or KeyObjectHandle, nonce, parallelism, tag length, memory, passes, secret, associated data, type). */
    constructor(mode: unknown, ...args: unknown[]) {
      this.#mode = jobMode(mode);
      const pass = args[0] === undefined ? new Uint8Array(0) : passOrKey(args[0], "pass");
      const [salt, secret, ad] = [args[1], args[6], args[7]].map((value, i) =>
        sized(value === undefined ? new Uint8Array(0) : deps.bufferBytes(value), ["salt", "secret", "ad"][i] ?? "")
      );
      const [lanes, keylen, memcost, iter, type] = [args[2], args[3], args[4], args[5], args[8]];
      check(
        isUint32(lanes) && isUint32(keylen) && isUint32(memcost) && isUint32(iter) && isUint32(type),
        "Argon2Job arguments"
      );
      const [p, sa, se, a] = [pass, salt, secret, ad].map((bytes) => bytes ?? new Uint8Array(0)) as [
        Uint8Array,
        Uint8Array,
        Uint8Array,
        Uint8Array
      ];
      this.#work = () =>
        derived(
          openssl.scoped((a2) =>
            openssl.call(
              "oc_argon2",
              a2.bytes(p),
              p.byteLength,
              a2.bytes(sa),
              sa.byteLength,
              lanes,
              keylen,
              memcost,
              iter,
              a2.bytes(se),
              se.byteLength,
              a2.bytes(a),
              a.byteLength,
              type
            )
          ),
          NODE_CRYPTO_ERROR.argon2
        );
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  return { PBKDF2Job, ScryptJob, HKDFJob, RandomPrimeJob, CheckPrimeJob, Argon2Job };
}
