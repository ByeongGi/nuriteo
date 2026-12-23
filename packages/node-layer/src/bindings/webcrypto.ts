// internalBinding('crypto'), WebCrypto's secret-key jobs: HashJob, TurboShakeJob, KangarooTwelveJob,
// HmacJob, KmacJob, AESCipherJob, and ChaCha20Poly1305CipherJob, as Node v26.15.1's
// src/crypto/crypto_{hash,turboshake,hmac,kmac,aes,chacha20_poly1305}.cc expose them to lib/internal/crypto.
// Digests and HMAC run as crypto.ts runs them, TurboSHAKE and KangarooTwelve in crypto-turboshake.ts
// (Node computes them itself too), the rest in OpenSSL (native/openssl.cc): synchronously for
// kCryptoJobSync, on a later loop turn for kCryptoJobAsync and kCryptoJobWebCrypto (the second settling
// a promise). An async or WebCrypto AES-CTR, AES-CBC, or AES-GCM job over a large input runs in the
// engine's own SubtleCrypto instead (engineAes).
import type { Runtime } from "../runtime.ts";
import type { HostSubtle } from "../host.ts";
import { throwJobFailure } from "./crypto-failure.ts";
import { JOB, jobMode, runJob } from "./crypto-job.ts";
import { kangarooTwelve, turboShakeDigest } from "./crypto-turboshake.ts";
import type { KeyObjectHandleLike } from "./crypto-keys.ts";
import { nodeError } from "./openssl.ts";
import type { OpenSSL } from "./openssl.ts";

const CIPHER_ENCRYPT = 0;
const INT_MAX = 0x7fffffff;

/**
 * The input size from which an async AES job runs in the engine's SubtleCrypto. OpenSSL in wasm runs
 * AES at about 16 MB/s with almost no fixed cost; the engine costs an importKey and a promise round
 * trip (about 15 us in a Chrome worker, 25 to 300 us in a Node worker, whose SubtleCrypto waits for
 * the libuv pool), then runs at 0.9 GB/s (CBC) to several GB/s. At 4 KiB the engine took at most half
 * of OpenSSL's time in every run of test/bench-aes.ts and its Chrome counterpart; at 1 to 2 KiB a busy
 * Node worker sometimes lost.
 */
export const ENGINE_AES_MIN_BYTES = 4096;

/** AESKeyVariant: CTR, CBC, GCM, KW, OCB, each 128/192/256. */
const AES_MODE = ["AES-CTR", "AES-CBC", "AES-GCM", "AES-KW", "AES-OCB"] as const;
/** The GCM tag lengths WebCrypto accepts, in bytes. */
const GCM_TAG_BYTES: ReadonlySet<number> = new Set([4, 8, 12, 13, 14, 15, 16]);

/** Bytes the job owns: never a view of a SharedArrayBuffer, which SubtleCrypto refuses. */
type Owned = Uint8Array<ArrayBuffer>;
type AesJob = {
  readonly variant: number;
  readonly encrypt: boolean;
  readonly key: Owned;
  readonly iv: Owned | undefined;
  readonly bits: number;
  readonly aad: Owned;
  readonly input: Owned;
};

/**
 * The engine's SubtleCrypto parameters for a job whose result is the same as AES_Cipher's and
 * AES_CTR_Cipher's, or undefined to keep it in OpenSSL: CTR, CBC, and GCM with 128- or 256-bit keys
 * as long as the variant says (browsers lack AES-192), a GCM tag length WebCrypto has, and a CTR
 * counter that does not wrap (Node restarts it from zero; WebCrypto leaves that to the implementation).
 */
function engineAesParams(job: AesJob): AesCtrParams | AesCbcParams | AesGcmParams | undefined {
  const mode = AES_MODE[Math.floor(job.variant / 3)];
  if (
    job.variant % 3 === 1 ||
    job.key.byteLength !== 16 + 8 * (job.variant % 3) ||
    job.iv === undefined ||
    job.input.byteLength < ENGINE_AES_MIN_BYTES
  )
    return undefined;
  const iv = job.iv;
  switch (mode) {
    case "AES-CBC":
      return iv.byteLength === 16 ? { name: mode, iv } : undefined;
    case "AES-CTR": {
      if (iv.byteLength !== 16 || job.bits < 1 || job.bits > 128) return undefined;
      let counter = 0n;
      for (const byte of iv) counter = (counter << 8n) | BigInt(byte);
      const room = (1n << BigInt(job.bits)) - (counter & ((1n << BigInt(job.bits)) - 1n));
      return BigInt(Math.ceil(job.input.byteLength / 16)) <= room
        ? { name: mode, counter: iv, length: job.bits }
        : undefined;
    }
    case "AES-GCM":
      if (!GCM_TAG_BYTES.has(job.bits) || iv.byteLength === 0 || (!job.encrypt && job.input.byteLength < job.bits))
        return undefined;
      return { name: mode, iv, additionalData: job.aad, tagLength: job.bits * 8 };
    default:
      return undefined;
  }
}

/** The job in the engine's SubtleCrypto, or undefined when it does not qualify. */
function engineAes(subtle: HostSubtle | undefined, job: AesJob): Promise<ArrayBuffer> | undefined {
  const params = subtle === undefined ? undefined : engineAesParams(job);
  if (subtle === undefined || params === undefined) return undefined;
  return subtle
    .importKey("raw", job.key, params.name, false, [job.encrypt ? "encrypt" : "decrypt"])
    .then((key) => (job.encrypt ? subtle.encrypt(params, key, job.input) : subtle.decrypt(params, key, job.input)));
}

export type SecretKeyDeps = {
  /** HashTraits::AdditionalConfig for a hash name and output length in bits (throwing its errors), then DeriveBits. */
  readonly digestJob: (algorithm: string, lengthBits: number | undefined) => (data: Uint8Array) => Uint8Array;
  /** HmacTraits::AdditionalConfig for a hash name (throwing its errors), then DeriveBits. */
  readonly hmacJob: (algorithm: string) => (key: Uint8Array, data: Uint8Array) => Uint8Array;
  /** A view's bytes. */
  readonly bytes: (source: unknown) => Uint8Array;
  readonly isBufferSource: (value: unknown) => boolean;
  /** GetCShakeOptions: checks a functionName and a customization; true when either is given. */
  readonly cshakeOptions: (functionName: unknown, customization: unknown) => boolean;
  /** A secret KeyObjectHandle or KeyObject's handle. */
  readonly handleOf: (value: unknown) => KeyObjectHandleLike | undefined;
};

const arrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;
const isUint32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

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
  /** A copy of a view's bytes, refused past INT_MAX as ArrayBufferOrViewContents::CheckSizeInt32 does. */
  const sized = (value: unknown, what: string): Owned => {
    const bytes = deps.bytes(value);
    if (bytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", what);
    return bytes.slice();
  };

  /** DeriveBitsJob<HashTraits>: (mode, algorithm, data, length in bits[, functionName, customization]). */
  class HashJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #digest: (data: Uint8Array) => Uint8Array;
    readonly #data: Uint8Array;
    readonly #options: boolean;
    constructor(mode: unknown, algorithm: string, data: unknown, ...rest: unknown[]) {
      this.#mode = jobMode(mode);
      this.#digest = deps.digestJob(algorithm, rest[0] as number | undefined);
      this.#data = sized(data, "data is too big");
      this.#options = rest.length > 1 && deps.cshakeOptions(rest[1], rest[2]);
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, () => {
        // CShakeOptions::Initialize fails for any options below OpenSSL 4.0.
        if (this.#options) throwJobFailure(openssl);
        return arrayBuffer(this.#digest(this.#data));
      });
    }
  }

  /** DeriveBitsJob<TurboShakeTraits>: (mode, "TurboSHAKE128" or "TurboSHAKE256", domain separation, length in bytes, data). */
  class TurboShakeJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: unknown, algorithm: unknown, domainSeparation: unknown, length: unknown, data: unknown) {
      const jobKind = jobMode(mode);
      check(algorithm === "TurboSHAKE128" || algorithm === "TurboSHAKE256", "TurboSHAKE variant");
      check(
        isUint32(domainSeparation) && domainSeparation >= 0x01 && domainSeparation <= 0x7f,
        "TurboSHAKE domain separation"
      );
      check(isUint32(length), "TurboSHAKE output length");
      const input = sized(data, "data is too big");
      const bits = algorithm === "TurboSHAKE128" ? 128 : 256;
      this.#run = () => runJob(rt, this, jobKind, () => turboShakeDigest(bits, input, domainSeparation, length).buffer);
    }
    run(): unknown {
      return this.#run();
    }
  }

  /** DeriveBitsJob<KangarooTwelveTraits>: (mode, "KT128" or "KT256", customization, length in bytes, data). */
  class KangarooTwelveJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: unknown, algorithm: unknown, customization: unknown, length: unknown, data: unknown) {
      const jobKind = jobMode(mode);
      check(algorithm === "KT128" || algorithm === "KT256", "KangarooTwelve variant");
      const custom = customization === undefined ? new Uint8Array(0) : sized(customization, "customization is too big");
      check(isUint32(length), "KangarooTwelve output length");
      const input = sized(data, "data is too big");
      const bits = algorithm === "KT128" ? 128 : 256;
      this.#run = () => runJob(rt, this, jobKind, () => kangarooTwelve(bits, input, custom, length).buffer);
    }
    run(): unknown {
      return this.#run();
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
    /** (mode, sign or verify, hash name, KeyObjectHandle, data[, signature]). */
    constructor(
      mode: unknown,
      signMode: number,
      algorithm: string,
      handle: unknown,
      data: unknown,
      signature?: unknown
    ) {
      this.#mode = jobMode(mode);
      this.#sign = signMode === 0;
      this.#hmac = deps.hmacJob(algorithm);
      this.#key = secretOf(handle).slice();
      this.#data = sized(data, "data is too big");
      this.#signature = signature === undefined ? undefined : sized(signature, "signature is too big");
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, () => {
        const mac = this.#hmac(this.#key, this.#data);
        if (this.#sign) return arrayBuffer(mac);
        const signature = this.#signature ?? new Uint8Array(0);
        let difference = signature.byteLength ^ mac.byteLength;
        for (let i = 0; i < Math.min(mac.byteLength, signature.byteLength); i += 1)
          difference |= (mac[i] ?? 0) ^ (signature[i] ?? 0);
        return difference === 0;
      });
    }
  }

  /** CipherJob<AESCipherTraits>: (mode, cipherMode, handle, data, variant, iv or counter, counter bits or tag bytes, additionalData). */
  class AESCipherJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(
      mode: unknown,
      cipherMode: unknown,
      handle: unknown,
      data: unknown,
      variant: unknown,
      iv?: unknown,
      length?: unknown,
      additionalData?: unknown
    ) {
      const jobKind = jobMode(mode);
      const key = secretOf(handle).slice();
      const input = sized(data, "data is too large");
      check(isUint32(variant) && variant < 15, "AES variant");
      const wrap = variant >= 9 && variant <= 11;
      const ctr = variant <= 2;
      const aead = variant >= 6 && variant <= 8 ? true : variant >= 12;
      let ivBytes: Owned | undefined;
      let bits = 0;
      let aad: Owned = new Uint8Array(0);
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
      // AESCipherTraits::AdditionalConfig takes a GCM IV of any non-empty length; oc_aes_check holds it
      // to the cipher's IV length (12), so it checks such an IV as if it were 12 bytes.
      const gcm = variant >= 6 && variant <= 8;
      if (gcm && ivBytes !== undefined && ivBytes.byteLength === 0) throw nodeError("ERR_CRYPTO_INVALID_IV");
      const checkedIv = ivBytes === undefined ? -1 : gcm ? Math.max(ivBytes.byteLength, 12) : ivBytes.byteLength;
      if (openssl.call("oc_aes_check", variant, checkedIv, bits) !== 0) openssl.fail();
      const encrypt = cipherMode === CIPHER_ENCRYPT;
      const inOpenSSL = (): ArrayBuffer =>
        cipherResult(
          openssl.scoped((a) =>
            openssl.call(
              "oc_aes_cipher",
              variant,
              encrypt ? 1 : 0,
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
        );
      const job: AesJob = { variant, encrypt, key, iv: ivBytes, bits, aad, input };
      // A failure in the engine (a bad tag or padding, a parameter it refuses) runs the job again in
      // OpenSSL, which fails or succeeds as Node does and gives the error Node gives.
      this.#run = () =>
        runJob(
          rt,
          this,
          jobKind,
          () => (jobKind !== JOB.sync ? engineAes(rt.host.subtle, job)?.catch(inOpenSSL) : undefined) ?? inOpenSSL()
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
    constructor(mode: unknown, cipherMode: unknown, handle: unknown, data: unknown, ...rest: unknown[]) {
      const jobKind = jobMode(mode);
      const key = secretOf(handle).slice();
      const input = sized(data, "data is too large");
      const iv = deps.bytes(rest[0]);
      if (iv.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "iv is too large");
      if (iv.byteLength !== 12) throw nodeError("ERR_CRYPTO_INVALID_IV");
      const ivCopy = iv.slice();
      const aad =
        rest.length > 1 && deps.isBufferSource(rest[1])
          ? sized(rest[1], "additional data is too large")
          : new Uint8Array(0);
      const encrypt = cipherMode === CIPHER_ENCRYPT ? 1 : 0;
      this.#run = () =>
        runJob(rt, this, jobKind, () =>
          cipherResult(
            openssl.scoped((a) =>
              openssl.call(
                "oc_chacha20_poly1305",
                encrypt,
                a.bytes(key),
                key.byteLength,
                a.bytes(ivCopy),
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

  /** DeriveBitsJob<KmacTraits>: (mode, signMode, handle, "KMAC128" or "KMAC256", customization, length in bits, data[, signature]). */
  class KmacJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(
      mode: unknown,
      signMode: unknown,
      handle: unknown,
      algorithm: unknown,
      customization: unknown,
      length: unknown,
      data: unknown,
      signature?: unknown
    ) {
      const jobKind = jobMode(mode);
      const key = secretOf(handle).slice();
      check(algorithm === "KMAC128" || algorithm === "KMAC256", "KMAC variant");
      const custom = customization === undefined ? new Uint8Array(0) : sized(customization, "customization is too big");
      check(isUint32(length), "KMAC length");
      const input = sized(data, "data is too big");
      const expected = signature === undefined ? new Uint8Array(0) : sized(signature, "signature is too big");
      this.#run = () =>
        runJob(rt, this, jobKind, () => {
          // KmacTraits::DeriveBits returns false, with no error of its own, for a length not in whole bytes.
          if (length % 8 !== 0) throwJobFailure(openssl);
          const ok = openssl.scoped((a) =>
            openssl.call(
              "oc_kmac",
              algorithm === "KMAC256" ? 1 : 0,
              a.bytes(key),
              key.byteLength,
              a.bytes(custom),
              custom.byteLength,
              length / 8,
              a.bytes(input),
              input.byteLength
            )
          );
          if (ok === 0) throwJobFailure(openssl);
          const mac = openssl.takeOut();
          if (signMode === 0) return mac.buffer;
          // KmacTraits::EncodeOutput: equal sizes, and equal bytes unless both are empty.
          let difference = mac.byteLength === expected.byteLength ? 0 : 1;
          for (let i = 0; i < Math.min(mac.byteLength, expected.byteLength); i += 1)
            difference |= (mac[i] ?? 0) ^ (expected[i] ?? 0);
          return difference === 0;
        });
    }
    run(): unknown {
      return this.#run();
    }
  }

  return { HashJob, TurboShakeJob, KangarooTwelveJob, HmacJob, AESCipherJob, ChaCha20Poly1305CipherJob, KmacJob };
}
