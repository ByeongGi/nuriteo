// internalBinding('crypto'), key derivation and primes: PBKDF2Job, ScryptJob, HKDFJob,
// RandomPrimeJob, and CheckPrimeJob as src/crypto/crypto_{pbkdf2,scrypt,hkdf,random}.cc define them,
// over OpenSSL in node-native.wasm. Async jobs run on a later turn of the loop.
import type { Runtime } from "../runtime.ts";
import { runJob } from "./crypto-job.ts";
import { nodeError } from "./openssl.ts";
import type { OpenSSL } from "./openssl.ts";

export type KdfDeps = {
  /** ArrayBufferOrViewContents: a buffer source's bytes, copied. */
  readonly bufferBytes: (value: unknown) => Uint8Array;
  /** A secret KeyObjectHandle's bytes. */
  readonly secretOf: (handle: unknown) => Uint8Array;
};

const INT_MAX = 0x7fffffff;

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}
const isInt32 = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= -0x80000000 && value <= INT_MAX;
const isUint32 = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export function kdfMembers(rt: Runtime, openssl: OpenSSL, deps: KdfDeps): Record<string, unknown> {
  /** Digest::FromName, throwing ERR_CRYPTO_INVALID_DIGEST "Invalid digest: <name>" as AdditionalConfig does. */
  const digest = (name: unknown): number => {
    const md = openssl.scoped((a) => openssl.call("oc_digest_by_name", a.string(String(name))));
    if (md === 0) throw nodeError("ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${String(name)}`);
    return md;
  };
  /** A DeriveBits result: the output as an ArrayBuffer, or the captured errors. */
  const derived = (ok: number): ArrayBuffer => {
    if (ok === 0) {
      openssl.call("oc_job_failed", 0);
      openssl.fail();
    }
    return openssl.takeOut().buffer as ArrayBuffer;
  };
  const sized = (bytes: Uint8Array, what: string): Uint8Array => {
    if (bytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", `${what} is too large`);
    return bytes.slice();
  };

  class PBKDF2Job {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => ArrayBuffer;
    constructor(mode: number, pass: unknown, salt: unknown, iterations: unknown, length: unknown, digestName: unknown) {
      const passBytes = sized(deps.bufferBytes(pass), "pass");
      const saltBytes = sized(deps.bufferBytes(salt), "salt");
      check(isInt32(iterations) && isInt32(length) && typeof digestName === "string", "PBKDF2Job arguments");
      if (iterations < 0) throw nodeError("ERR_OUT_OF_RANGE", `iterations must be <= ${INT_MAX}`);
      if (length < 0) throw nodeError("ERR_OUT_OF_RANGE", `length must be <= ${INT_MAX}`);
      const md = digest(digestName);
      this.#mode = mode;
      this.#work = () =>
        derived(openssl.scoped((a) => openssl.call("oc_pbkdf2", md, a.bytes(passBytes), passBytes.byteLength, a.bytes(saltBytes), saltBytes.byteLength, iterations, length)));
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  class ScryptJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => ArrayBuffer;
    constructor(mode: number, pass: unknown, salt: unknown, N: unknown, r: unknown, p: unknown, maxmem: unknown, length: unknown) {
      const passBytes = sized(deps.bufferBytes(pass), "pass");
      const saltBytes = sized(deps.bufferBytes(salt), "salt");
      check(isUint32(N) && isUint32(r) && isUint32(p) && typeof maxmem === "number" && isInt32(length) && length >= 0, "ScryptJob arguments");
      const mem = Math.trunc(maxmem);
      if (openssl.call("oc_scrypt_check", N, r, p, mem) === 0) openssl.fail();
      this.#mode = mode;
      this.#work = () =>
        derived(openssl.scoped((a) => openssl.call("oc_scrypt", a.bytes(passBytes), passBytes.byteLength, a.bytes(saltBytes), saltBytes.byteLength, N, r, p, mem, length)));
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  class HKDFJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #work: () => ArrayBuffer;
    constructor(mode: number, hash: unknown, key: unknown, salt: unknown, info: unknown, length: unknown) {
      check(typeof hash === "string" && isUint32(length), "HKDFJob arguments");
      const md = digest(hash);
      const keyBytes = deps.secretOf(key).slice();
      const saltBytes = deps.bufferBytes(salt);
      const infoBytes = deps.bufferBytes(info);
      if (saltBytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "salt is too big");
      if (infoBytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "info is too big");
      const saltCopy = saltBytes.slice();
      const infoCopy = infoBytes.slice();
      if (openssl.call("oc_hkdf_check", md, length) === 0) throw nodeError("ERR_CRYPTO_INVALID_KEYLEN");
      this.#mode = mode;
      this.#work = () =>
        derived(
          openssl.scoped((a) =>
            openssl.call("oc_hkdf", md, a.bytes(keyBytes), keyBytes.byteLength, a.bytes(infoCopy), infoCopy.byteLength, a.bytes(saltCopy), saltCopy.byteLength, length)
          )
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
    constructor(mode: number, size: unknown, safe: unknown, add: unknown, rem: unknown) {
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
        if (addValue.toString(2).length > size && addValue !== 0n) throw nodeError("ERR_OUT_OF_RANGE", "invalid options.add");
        if (remBytes !== undefined && addValue <= toBigInt(remBytes)) throw nodeError("ERR_OUT_OF_RANGE", "invalid options.rem");
      }
      this.#mode = mode;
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
    constructor(mode: number, candidate: unknown, checks: unknown) {
      const bytes = deps.bufferBytes(candidate).slice();
      check(isInt32(checks) && checks >= 0, "CheckPrimeJob arguments");
      this.#mode = mode;
      this.#work = () => {
        const answer = openssl.scoped((a) => openssl.call("oc_check_prime", a.bytes(bytes), bytes.byteLength, checks));
        if (answer === -1) {
          openssl.call("oc_job_failed", 0);
          openssl.fail();
        }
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
    constructor(mode: number, ...args: unknown[]) {
      const [pass, salt, secret, ad] = [args[0], args[1], args[6], args[7]].map((value, i) =>
        sized(value === undefined ? new Uint8Array(0) : deps.bufferBytes(value), ["pass", "salt", "secret", "ad"][i] ?? "")
      );
      const [lanes, keylen, memcost, iter, type] = [args[2], args[3], args[4], args[5], args[8]];
      check(isUint32(lanes) && isUint32(keylen) && isUint32(memcost) && isUint32(iter) && isUint32(type), "Argon2Job arguments");
      const [p, sa, se, a] = [pass, salt, secret, ad].map((bytes) => bytes ?? new Uint8Array(0)) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
      this.#mode = mode;
      this.#work = () =>
        derived(
          openssl.scoped((a2) =>
            openssl.call("oc_argon2", a2.bytes(p), p.byteLength, a2.bytes(sa), sa.byteLength, lanes, keylen, memcost, iter, a2.bytes(se), se.byteLength, a2.bytes(a), a.byteLength, type)
          )
        );
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, this.#work);
    }
  }

  return { PBKDF2Job, ScryptJob, HKDFJob, RandomPrimeJob, CheckPrimeJob, Argon2Job };
}
