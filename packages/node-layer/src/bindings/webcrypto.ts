// internalBinding('crypto'), WebCrypto's secret-key jobs: HashJob, HmacJob, AESCipherJob, and
// ChaCha20Poly1305CipherJob, as src/crypto/crypto_{hash,hmac,aes,chacha20_poly1305}.cc expose them to
// lib/internal/crypto. Digests and HMAC run as crypto.ts runs them, the ciphers in OpenSSL (native/openssl.cc),
// synchronously for kCryptoJobSync and on a later loop turn for kCryptoJobAsync.
import type { Runtime } from "../runtime.ts";
import { runJob } from "./crypto-job.ts";
import type { KeyObjectHandleLike } from "./crypto-keys.ts";
import { nodeError } from "./openssl.ts";
import type { OpenSSL } from "./openssl.ts";

const CIPHER_ENCRYPT = 0;
const INT_MAX = 0x7fffffff;

export type SecretKeyDeps = {
  /** HashTraits::AdditionalConfig for a hash name and output length in bits (throwing its errors), then DeriveBits. */
  readonly digestJob: (algorithm: string, lengthBits: number | undefined) => (data: Uint8Array) => Uint8Array;
  /** HmacTraits::AdditionalConfig for a hash name (throwing its errors), then DeriveBits. */
  readonly hmacJob: (algorithm: string) => (key: Uint8Array, data: Uint8Array) => Uint8Array;
  /** A view's bytes. */
  readonly bytes: (source: unknown) => Uint8Array;
  readonly isBufferSource: (value: unknown) => boolean;
  /** A secret KeyObjectHandle or KeyObject's handle. */
  readonly handleOf: (value: unknown) => KeyObjectHandleLike | undefined;
};

const arrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;
const isUint32 = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}

export function secretKeyMembers(rt: Runtime, openssl: OpenSSL, deps: SecretKeyDeps): Record<string, unknown> {
  const secretOf = (handle: unknown): Uint8Array => {
    const key = deps.handleOf(handle);
    check(key !== undefined, "a KeyObjectHandle was expected");
    return key.secret;
  };
  /** CipherJob's DoThreadPoolWork result: the output, or the job's captured errors. */
  const cipherResult = (status: number): ArrayBuffer => {
    if (status !== 1) {
      openssl.call("oc_job_failed", status === 2 ? 3 : 2);
      openssl.fail();
    }
    return openssl.takeOut().buffer as ArrayBuffer;
  };
  const sized = (value: unknown, what: string): Uint8Array => {
    const bytes = deps.bytes(value);
    if (bytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", what);
    return bytes.slice();
  };

  class HashJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #digest: (data: Uint8Array) => Uint8Array;
    readonly #data: Uint8Array;
    constructor(mode: number, algorithm: string, data: unknown, length?: number) {
      this.#mode = mode;
      this.#digest = deps.digestJob(algorithm, length);
      this.#data = sized(data, "data is too big");
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, () => arrayBuffer(this.#digest(this.#data)));
    }
  }

  class HmacJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #sign: boolean;
    readonly #hmac: (key: Uint8Array, data: Uint8Array) => Uint8Array;
    readonly #key: Uint8Array;
    readonly #data: Uint8Array;
    readonly #signature: Uint8Array | undefined;
    constructor(mode: number, signMode: number, algorithm: string, handle: unknown, data: unknown, signature?: unknown) {
      this.#mode = mode;
      this.#sign = signMode === 0;
      this.#hmac = deps.hmacJob(algorithm);
      this.#key = secretOf(handle).slice();
      this.#data = deps.bytes(data).slice();
      this.#signature = signature === undefined ? undefined : deps.bytes(signature).slice();
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, () => {
        const mac = this.#hmac(this.#key, this.#data);
        if (this.#sign) return arrayBuffer(mac);
        const signature = this.#signature ?? new Uint8Array(0);
        let difference = signature.byteLength ^ mac.byteLength;
        for (let i = 0; i < Math.min(mac.byteLength, signature.byteLength); i += 1) difference |= (mac[i] ?? 0) ^ (signature[i] ?? 0);
        return difference === 0;
      });
    }
  }

  /** CipherJob<AESCipherTraits>: (mode, cipherMode, handle, data, variant, iv or counter, counter bits or tag bytes, additionalData). */
  class AESCipherJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: number, cipherMode: unknown, handle: unknown, data: unknown, variant: unknown, iv?: unknown, length?: unknown, additionalData?: unknown) {
      const key = secretOf(handle).slice();
      const input = sized(data, "data is too large");
      check(isUint32(variant) && variant < 15, "AES variant");
      const wrap = variant >= 9 && variant <= 11;
      const ctr = variant <= 2;
      const aead = variant >= 6 && variant <= 8 ? true : variant >= 12;
      let ivBytes: Uint8Array | undefined;
      let bits = 0;
      let aad: Uint8Array = new Uint8Array(0);
      if (!wrap) {
        ivBytes = sized(iv, "iv is too big");
        if (ctr) {
          check(isUint32(length), "counter length");
          bits = length;
        } else if (aead) {
          if (!isUint32(length)) throw nodeError("ERR_CRYPTO_INVALID_TAG_LENGTH");
          bits = length;
          if (deps.isBufferSource(additionalData)) aad = sized(additionalData, "additionalData is too big");
        }
      }
      if (openssl.call("oc_aes_check", variant, ivBytes === undefined ? -1 : ivBytes.byteLength, bits) !== 0) openssl.fail();
      const encrypt = cipherMode === CIPHER_ENCRYPT ? 1 : 0;
      this.#run = () =>
        runJob(rt, this, mode, () =>
          cipherResult(
            openssl.scoped((a) =>
              openssl.call(
                "oc_aes_cipher",
                variant,
                encrypt,
                a.bytes(key),
                key.byteLength,
                ivBytes === undefined ? 0 : a.bytes(ivBytes),
                ivBytes === undefined ? -1 : ivBytes.byteLength,
                bits,
                a.bytes(aad),
                aad.byteLength,
                a.bytes(input),
                input.byteLength
              )
            )
          )
        );
    }
    run(): unknown {
      return this.#run();
    }
  }

  /** CipherJob<ChaCha20Poly1305CipherTraits>: (mode, cipherMode, handle, data, iv, additionalData). */
  class ChaCha20Poly1305CipherJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: number, cipherMode: unknown, handle: unknown, data: unknown, ...rest: unknown[]) {
      const key = secretOf(handle).slice();
      const input = sized(data, "data is too large");
      const iv = deps.bytes(rest[0]);
      if (iv.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "iv is too large");
      if (iv.byteLength !== 12) throw nodeError("ERR_CRYPTO_INVALID_IV");
      const ivCopy = iv.slice();
      const aad = rest.length > 1 && deps.isBufferSource(rest[1]) ? sized(rest[1], "additional data is too large") : new Uint8Array(0);
      const encrypt = cipherMode === CIPHER_ENCRYPT ? 1 : 0;
      this.#run = () =>
        runJob(rt, this, mode, () =>
          cipherResult(
            openssl.scoped((a) =>
              openssl.call("oc_chacha20_poly1305", encrypt, a.bytes(key), key.byteLength, a.bytes(ivCopy), a.bytes(aad), aad.byteLength, a.bytes(input), input.byteLength)
            )
          )
        );
    }
    run(): unknown {
      return this.#run();
    }
  }

  /** KmacJob: (mode, signMode, handle, algorithm, customization, length in bytes, data, signature). */
  class KmacJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: number, signMode: unknown, handle: unknown, algorithm: unknown, customization: unknown, length: unknown, data: unknown, signature?: unknown) {
      const key = secretOf(handle).slice();
      check(algorithm === "KMAC128" || algorithm === "KMAC256", "KMAC variant");
      const custom = customization === undefined ? new Uint8Array(0) : sized(customization, "customization is too big");
      check(isUint32(length), "KMAC length");
      const input = sized(data, "data is too big");
      const expected = signature === undefined ? new Uint8Array(0) : sized(signature, "signature is too big");
      this.#run = () =>
        runJob(rt, this, mode, () => {
          const ok = openssl.scoped((a) =>
            openssl.call("oc_kmac", algorithm === "KMAC256" ? 1 : 0, a.bytes(key), key.byteLength, a.bytes(custom), custom.byteLength, length, a.bytes(input), input.byteLength)
          );
          if (ok === 0) {
            openssl.call("oc_job_failed", 0);
            openssl.fail();
          }
          const mac = openssl.takeOut();
          if (signMode === 0) return mac.buffer;
          let difference = mac.byteLength === expected.byteLength && mac.byteLength > 0 ? 0 : 1;
          for (let i = 0; i < Math.min(mac.byteLength, expected.byteLength); i += 1) difference |= (mac[i] ?? 0) ^ (expected[i] ?? 0);
          return difference === 0;
        });
    }
    run(): unknown {
      return this.#run();
    }
  }

  return { HashJob, HmacJob, AESCipherJob, ChaCha20Poly1305CipherJob, KmacJob };
}
