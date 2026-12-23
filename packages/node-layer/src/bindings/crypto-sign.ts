// internalBinding('crypto'), operations on asymmetric keys: Sign, Verify, SignJob, the RSA
// publicEncrypt family, ECDH, DiffieHellman, DHBitsJob, the KEM jobs and WebCrypto's RSA-OAEP job, as
// Node v26.15.1's src/crypto/crypto_{sig,cipher,ec,dh,rsa,kem}.cc expose them. A key argument takes
// five slots (data, format, type, passphrase, namedCurve). OpenSSL does the work in node-native.wasm (native/openssl.cc, native/pqc.cc); async jobs run
// on a later loop turn.
import type { Runtime } from "../runtime.ts";
import { JOB, runJob, ThrowFromRun } from "./crypto-job.ts";
import type { Keys } from "./crypto-keys.ts";
import { nodeError } from "./openssl.ts";
import type { OpenSSL } from "./openssl.ts";

export type SignDeps = {
  readonly bufferBytes: (value: unknown) => Uint8Array;
  readonly inputBytes: (data: unknown, encoding: unknown) => Uint8Array;
  readonly toBuffer: (bytes: Uint8Array) => Uint8Array;
};

const INT_MIN = -0x80000000;
const INT_MAX = 0x7fffffff;
const SIGN = 0;
const [ED25519_ID, ED448_ID] = [1087, 1088];

/**
 * ncrypto's kEd25519SmallOrderPoints and kEd448SmallOrderPoints: SignTraits::DeriveBits rejects a
 * verified EdDSA signature whose R or public key is one of these (hasSmallOrderEdDsaPoint).
 */
const SMALL_ORDER_POINTS: ReadonlyMap<number, readonly string[]> = new Map([
  [
    32,
    [
      "0100000000000000000000000000000000000000000000000000000000000000",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "0000000000000000000000000000000000000000000000000000000000000080",
      "0000000000000000000000000000000000000000000000000000000000000000",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
      "0100000000000000000000000000000000000000000000000000000000000080",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"
    ]
  ],
  [
    57,
    [
      "010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
      "fefffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffffffffffffffffffffffffffffffffffffffffffffffffff00",
      "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
      "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000080"
    ]
  ]
]);
const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Big-endian unsigned magnitudes, as BN_bin2bn reads them. */
const stripZeros = (bytes: Uint8Array): Uint8Array => {
  let start = 0;
  while (start < bytes.byteLength && bytes[start] === 0) start += 1;
  return bytes.subarray(start);
};
const bitLength = (bytes: Uint8Array): number => {
  const digits = stripZeros(bytes);
  return digits.byteLength === 0 ? 0 : (digits.byteLength - 1) * 8 + (32 - Math.clz32(digits[0]!));
};
const compareUnsigned = (a: Uint8Array, b: Uint8Array): number => {
  const [x, y] = [stripZeros(a), stripZeros(b)];
  if (x.byteLength !== y.byteLength) return x.byteLength - y.byteLength;
  for (let i = 0; i < x.byteLength; i += 1) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
};

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}
const isInt32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= INT_MIN && value <= INT_MAX;
const isUint32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export function signMembers(rt: Runtime, openssl: OpenSSL, keys: Keys, deps: SignDeps): Record<string, unknown> {
  const take = (): Uint8Array => openssl.takeOut();
  const ok = (result: number): void => {
    if (result === 0) openssl.fail();
  };
  const finalizer = new FinalizationRegistry<readonly [string, number]>(([free, pointer]) =>
    openssl.call(free as `oc_${string}`, pointer)
  );
  /** A glue object freed with `free` when `owner` is collected. */
  const own = (owner: object, free: `oc_${string}`, pointer: number): number => {
    finalizer.register(owner, [free, pointer]);
    return pointer;
  };

  /** EVPKeyPointer::hasSmallOrderEdDsaPoint: R (the signature's first half) or the public key. */
  const hasSmallOrderEdDsaPoint = (key: number, signature: Uint8Array): boolean => {
    const id = openssl.call("oc_key_id", key);
    const size = id === ED25519_ID ? 32 : id === ED448_ID ? 57 : 0;
    if (size === 0 || signature.byteLength !== size * 2) return false;
    const points = SMALL_ORDER_POINTS.get(size)!;
    if (points.includes(hex(signature.subarray(0, size)))) return true;
    if (openssl.call("oc_key_raw", key, 0) === 0) {
      openssl.call("oc_clear_errors");
      return false;
    }
    return points.includes(hex(take()));
  };

  /** GetPaddingFromJS / GetSaltLenFromJS: INT_MIN for "not given". */
  const optionalInt = (value: unknown): number => {
    if (value === undefined) return INT_MIN;
    check(isInt32(value), "an int32 option");
    return value;
  };
  const sigEncoding = (value: unknown): number => {
    check(isInt32(value), "a signature encoding");
    return value;
  };

  class SignBase {
    readonly #sign: number;
    constructor() {
      this.#sign = own(this, "oc_sign_free", openssl.call("oc_sign_new"));
    }
    protected get state(): number {
      return this.#sign;
    }
    init(algorithm: unknown): void {
      ok(openssl.scoped((a) => openssl.call("oc_sign_init", this.#sign, a.string(String(algorithm)))));
    }
    update(data: unknown, encoding: unknown): void {
      const bytes = deps.inputBytes(data, encoding);
      ok(openssl.scoped((a) => openssl.call("oc_sign_update", this.#sign, a.bytes(bytes), bytes.byteLength)));
    }
  }

  class Sign extends SignBase {
    sign(...args: unknown[]): Uint8Array {
      const key = keys.parsePrivate(args, 0, true);
      return keys.withKey(key, (pointer) => {
        const [padding, saltLength, encoding] = [
          optionalInt(args[key.next]),
          optionalInt(args[key.next + 1]),
          sigEncoding(args[key.next + 2])
        ];
        ok(openssl.call("oc_sign_final", this.state, pointer, padding, saltLength, encoding));
        return deps.toBuffer(take());
      });
    }
  }

  class Verify extends SignBase {
    verify(...args: unknown[]): boolean {
      const key = keys.parsePublicOrPrivate(args, 0);
      return keys.withKey(key, (pointer) => {
        const signature = deps.bufferBytes(args[key.next]);
        if (signature.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "buffer is too big");
        const [padding, saltLength, encoding] = [
          optionalInt(args[key.next + 1]),
          optionalInt(args[key.next + 2]),
          sigEncoding(args[key.next + 3])
        ];
        const result = openssl.scoped((a) =>
          openssl.call(
            "oc_verify_final",
            this.state,
            pointer,
            a.bytes(signature),
            signature.byteLength,
            padding,
            saltLength,
            encoding
          )
        );
        if (result === -1) openssl.fail();
        return result === 1;
      });
    }
  }

  class SignJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(jobMode: number, ...args: unknown[]) {
      const mode = args[0];
      check(isUint32(mode), "sign mode");
      const key = mode === SIGN ? keys.parsePrivate(args, 1, true) : keys.parsePublicOrPrivate(args, 1);
      let keep: object | undefined = key.handle;
      const release = (): void => {
        if (key.owned) openssl.call("oc_key_free", key.key);
        keep = undefined;
      };
      try {
        const data = deps.bufferBytes(args[6]).slice();
        if (data.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "data is too big");
        let md = 0;
        if (typeof args[7] === "string") {
          const name = args[7];
          md = openssl.scoped((a) => openssl.call("oc_digest_by_name", a.string(name)));
          if (md === 0) throw nodeError("ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${name}`);
        }
        const saltLength = isInt32(args[8]) ? args[8] : INT_MIN;
        const padding = isUint32(args[9]) ? args[9] : INT_MIN;
        let encoding = 0;
        if (isUint32(args[10])) {
          encoding = args[10];
          if (encoding > 1) throw nodeError("ERR_OUT_OF_RANGE", "invalid signature encoding");
        }
        let context: Uint8Array | undefined;
        if (args[11] !== undefined) {
          context = deps.bufferBytes(args[11]).slice();
          if (context.byteLength > 255) throw nodeError("ERR_OUT_OF_RANGE", "context string must be at most 255 bytes");
        }
        let signature: Uint8Array = new Uint8Array(0);
        if (mode !== SIGN) {
          const given = deps.bufferBytes(args[12]);
          if (given.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "signature is too big");
          // SignTraits::AdditionalConfig turns a P1363 signature into DER before the work.
          if (encoding === 1) {
            openssl.scoped((a) => openssl.call("oc_sig_to_der", key.key, a.bytes(given), given.byteLength));
            signature = take();
          } else {
            signature = given.slice();
          }
        }
        this.#run = () =>
          runJob(rt, this, jobMode, () => {
            try {
              void keep;
              const result = openssl.scoped((a) =>
                openssl.call(
                  "oc_sign_job",
                  key.key,
                  mode,
                  a.bytes(data),
                  data.byteLength,
                  md,
                  padding,
                  saltLength,
                  encoding,
                  context === undefined ? 0 : a.bytes(context),
                  context === undefined ? -1 : context.byteLength,
                  a.bytes(signature),
                  signature.byteLength,
                  jobMode === 1 ? 1 : 0
                )
              );
              if (result === -1) {
                const thrown = openssl.takeError();
                if (thrown !== undefined) throw new ThrowFromRun(thrown);
                openssl.call("oc_job_failed", 0);
                openssl.fail();
              }
              if (mode === SIGN) return take().buffer;
              return result === 1 && !hasSmallOrderEdDsaPoint(key.key, signature);
            } finally {
              release();
            }
          });
      } catch (error) {
        release();
        throw error;
      }
    }
    run(): unknown {
      return this.#run();
    }
  }

  /** Whether node-native.wasm's oc_pkey_cipher takes the MGF1 digest name as a ninth argument. */
  const cipherTakesMgf1 = (): boolean =>
    (openssl.wasm as unknown as Record<string, (...args: number[]) => number>)["oc_pkey_cipher"]!.length >= 9;
  const digestOf = (name: string): number => openssl.scoped((a) => openssl.call("oc_digest_by_name", a.string(name)));

  /**
   * PublicKeyCipher::Cipher<operation, cipher>: (key slots..., buffer, padding, oaepHash, oaepLabel,
   * mgf1Hash). Every key goes through GetPublicOrPrivateKeyFromJs, which takes a STORE URI for the
   * private operations.
   */
  const publicKeyCipher =
    (op: number) =>
    (...args: unknown[]): Uint8Array => {
      const key = keys.parsePublicOrPrivate(args, 0, op === 1 || op === 2);
      return keys.withKey(key, (pointer) => {
        const at = key.next;
        const data = deps.bufferBytes(args[at]);
        const padding = Number(args[at + 1]) >>> 0;
        const hash = args[at + 2];
        const label = args[at + 3] === undefined ? undefined : deps.bufferBytes(args[at + 3]);
        const mgf1 = args[at + 4];
        if (typeof mgf1 === "string") {
          const md = digestOf(mgf1);
          if (md === 0) throw nodeError("ERR_OSSL_EVP_INVALID_DIGEST", "Invalid digest used");
          // Without the native argument OpenSSL uses the OAEP digest (SHA-1 by default) for MGF1.
          if (!cipherTakesMgf1() && md !== digestOf(typeof hash === "string" ? hash : "sha1")) {
            throw nodeError(
              "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
              "mgf1Hash other than oaepHash needs a rebuilt node-native.wasm (oc_pkey_cipher's mgf1_hash)"
            );
          }
        }
        ok(
          openssl.scoped((a) =>
            openssl.call(
              "oc_pkey_cipher",
              op,
              pointer,
              a.bytes(data),
              data.byteLength,
              padding,
              typeof hash === "string" ? a.string(hash) : 0,
              label === undefined ? 0 : a.bytes(label),
              label === undefined ? -1 : label.byteLength,
              typeof mgf1 === "string" ? a.string(mgf1) : 0
            )
          )
        );
        return deps.toBuffer(take());
      });
    };

  class ECDH {
    readonly #ecdh: number;
    constructor(curve: unknown) {
      check(typeof curve === "string", "ECDH takes a curve name");
      const ecdh = openssl.scoped((a) => openssl.call("oc_ecdh_new", a.string(curve)));
      ok(ecdh);
      this.#ecdh = own(this, "oc_ecdh_free", ecdh);
    }
    generateKeys(): void {
      ok(openssl.call("oc_ecdh_generate_keys", this.#ecdh));
    }
    computeSecret(key: unknown): Uint8Array | string {
      const bytes = deps.bufferBytes(key);
      const result = openssl.scoped((a) =>
        openssl.call("oc_ecdh_compute_secret", this.#ecdh, a.bytes(bytes), bytes.byteLength)
      );
      ok(result);
      if (result === 2) return "ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY";
      return deps.toBuffer(take());
    }
    getPublicKey(form: unknown): Uint8Array {
      ok(openssl.call("oc_ecdh_get_public_key", this.#ecdh, Number(form) >>> 0));
      return deps.toBuffer(take());
    }
    getPrivateKey(): Uint8Array {
      ok(openssl.call("oc_ecdh_get_private_key", this.#ecdh));
      return deps.toBuffer(take());
    }
    setPrivateKey(key: unknown): void {
      const bytes = deps.bufferBytes(key);
      ok(openssl.scoped((a) => openssl.call("oc_ecdh_set_private_key", this.#ecdh, a.bytes(bytes), bytes.byteLength)));
    }
    setPublicKey(key: unknown): void {
      const bytes = deps.bufferBytes(key);
      ok(openssl.scoped((a) => openssl.call("oc_ecdh_set_public_key", this.#ecdh, a.bytes(bytes), bytes.byteLength)));
    }
  }

  /** The verifyError accessor of both DiffieHellman classes, and their shared methods. */
  class DiffieHellmanBase {
    readonly #dh: number;
    constructor(dh: number) {
      ok(dh);
      this.#dh = own(this, "oc_dh_free", dh);
    }
    get verifyError(): number {
      const result = openssl.call("oc_dh_check", this.#dh);
      if (result === -1) openssl.fail();
      return result;
    }
    #get(which: number): Uint8Array {
      ok(openssl.call("oc_dh_get", this.#dh, which));
      return deps.toBuffer(take());
    }
    generateKeys(): Uint8Array {
      return this.#get(0);
    }
    getPrime(): Uint8Array {
      return this.#get(1);
    }
    getGenerator(): Uint8Array {
      return this.#get(2);
    }
    getPublicKey(): Uint8Array {
      return this.#get(3);
    }
    getPrivateKey(): Uint8Array {
      return this.#get(4);
    }
    computeSecret(key: unknown): Uint8Array {
      const bytes = deps.bufferBytes(key);
      ok(openssl.scoped((a) => openssl.call("oc_dh_compute_secret", this.#dh, a.bytes(bytes), bytes.byteLength)));
      return deps.toBuffer(take());
    }
    setPublicKey(key: unknown): void {
      const bytes = deps.bufferBytes(key);
      openssl.scoped((a) => openssl.call("oc_dh_set", this.#dh, 0, a.bytes(bytes), bytes.byteLength));
      openssl.check();
    }
    setPrivateKey(key: unknown): void {
      const bytes = deps.bufferBytes(key);
      openssl.scoped((a) => openssl.call("oc_dh_set", this.#dh, 1, a.bytes(bytes), bytes.byteLength));
      openssl.check();
    }
  }

  class DiffieHellman extends DiffieHellmanBase {
    constructor(...args: unknown[]) {
      if (args.length !== 2) throw nodeError("ERR_MISSING_ARGS", "Constructor must have two arguments");
      const [prime, generator] = args;
      if (isInt32(prime)) {
        if (prime >= 2 && !isInt32(generator))
          throw nodeError("ERR_INVALID_ARG_TYPE", "Second argument must be an int32");
        super(openssl.call("oc_dh_new_size", prime, isInt32(generator) ? generator : 0));
        return;
      }
      const p = deps.bufferBytes(prime);
      const g = isInt32(generator) ? undefined : deps.bufferBytes(generator);
      // Node 26 (NCRYPTO_USE_OPENSSL3_PROVIDER): a generator not below a prime of 512 bits or more is
      // DH_R_BAD_GENERATOR; oc_dh_new_prime with generator 0 records exactly that error.
      if (g !== undefined && bitLength(p) >= 512 && compareUnsigned(g, p) >= 0) {
        openssl.scoped((a) => openssl.call("oc_dh_new_prime", a.bytes(p), p.byteLength, 0, 0, -1));
        openssl.fail();
      }
      super(
        openssl.scoped((a) =>
          openssl.call(
            "oc_dh_new_prime",
            a.bytes(p),
            p.byteLength,
            isInt32(generator) ? generator : 0,
            g === undefined ? 0 : a.bytes(g),
            g === undefined ? -1 : g.byteLength
          )
        )
      );
    }
  }

  class DiffieHellmanGroup extends DiffieHellmanBase {
    constructor(...args: unknown[]) {
      check(args.length === 1, "DiffieHellmanGroup takes a name");
      const [name] = args;
      if (typeof name !== "string") throw nodeError("ERR_INVALID_ARG_TYPE", "Group name must be a string");
      super(openssl.scoped((a) => openssl.call("oc_dh_new_group", a.string(name))));
    }
  }

  /**
   * DHBitsJob: (mode, public key slots..., private key slots...). DHBitsTraits::AdditionalConfig reads
   * the public key with GetPublicOrPrivateKeyFromJs, the private one with GetPrivateKeyFromJs; DH, EC,
   * X25519 and X448 keys all derive with DHPointer::stateless.
   */
  class DHBitsJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: number, ...args: unknown[]) {
      const pub = keys.parsePublicOrPrivate(args, 0);
      let priv: ReturnType<Keys["parsePrivate"]> | undefined;
      let keep: unknown[] | undefined;
      const release = (): void => {
        if (pub.owned) openssl.call("oc_key_free", pub.key);
        if (priv?.owned === true) openssl.call("oc_key_free", priv.key);
        keep = undefined;
      };
      try {
        priv = keys.parsePrivate(args, pub.next, true);
      } catch (error) {
        release();
        throw error;
      }
      const privateKey = priv;
      keep = [pub.handle, privateKey.handle];
      this.#run = () =>
        runJob(rt, this, mode, () => {
          try {
            void keep;
            // DeriveBitsJob captures OpenSSL's queue (library, reason, code) in every mode.
            const result = openssl.call("oc_dh_bits", pub.key, privateKey.key, 1);
            if (result === 0) {
              const thrown = openssl.takeError();
              if (thrown !== undefined) throw thrown;
              openssl.call("oc_job_failed", 0);
              openssl.fail();
            }
            return take().buffer;
          } finally {
            release();
          }
        });
    }
    run(): unknown {
      return this.#run();
    }
  }

  /** CipherJob<RSACipherTraits>: (mode, cipherMode, handle, data, variant, hash, label). */
  class RSACipherJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(
      mode: number,
      cipherMode: unknown,
      handle: unknown,
      data: unknown,
      variant: unknown,
      hash: unknown,
      label: unknown
    ) {
      const key = keys.handleOf(handle);
      check(key !== undefined, "RSACipherJob key");
      const input = deps.bufferBytes(data).slice();
      if (input.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "data is too large");
      if (variant !== 2) throw nodeError("ERR_CRYPTO_INVALID_KEYTYPE");
      const md = openssl.scoped((a) => openssl.call("oc_digest_by_name", a.string(String(hash))));
      if (md === 0) throw nodeError("ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${String(hash)}`);
      const labelBytes = label === undefined || label === null ? undefined : deps.bufferBytes(label).slice();
      this.#run = () =>
        runJob(rt, this, mode, () => {
          const result = openssl.scoped((a) =>
            openssl.call(
              "oc_rsa_oaep",
              key.key,
              cipherMode === 1 ? 1 : 0,
              md,
              labelBytes === undefined ? 0 : a.bytes(labelBytes),
              labelBytes === undefined ? -1 : labelBytes.byteLength,
              a.bytes(input),
              input.byteLength
            )
          );
          if (result === 0) {
            openssl.call("oc_job_failed", 2);
            openssl.fail();
          }
          return take().buffer;
        });
    }
    run(): unknown {
      return this.#run();
    }
  }

  /**
   * KEMEncapsulateJob (mode, key, format, type, passphrase) and KEMDecapsulateJob (the same, then the
   * ciphertext): DeriveBitsJob<KEM{En,De}capsulateTraits>.
   */
  const kemJob = (decapsulate: boolean) =>
    class {
      ondone: unknown = undefined;
      readonly #run: () => unknown;
      constructor(jobMode: number, ...args: unknown[]) {
        const key = decapsulate ? keys.parsePrivate(args, 0, true) : keys.parsePublicOrPrivate(args, 0);
        const webCrypto = jobMode === JOB.webCrypto;
        let keep: object | undefined = key.handle;
        const release = (): void => {
          if (key.owned) openssl.call("oc_key_free", key.key);
          keep = undefined;
        };
        try {
          let ciphertext = new Uint8Array(0);
          if (decapsulate) {
            ciphertext = deps.bufferBytes(args[key.next]).slice();
            if (ciphertext.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "ciphertext is too big");
          }
          this.#run = () =>
            runJob(rt, this, jobMode, () => {
              try {
                void keep;
                const result = openssl.scoped((a) =>
                  openssl.call("oc_kem", key.key, decapsulate ? 1 : 0, a.bytes(ciphertext), ciphertext.byteLength, 0)
                );
                if (result === 0) {
                  // NodeCryptoError::{EN,DE}CAPSULATION_FAILED with ERR_CRYPTO_OPERATION_FAILED; OpenSSL's queue is dropped.
                  openssl.call("oc_clear_errors");
                  throw nodeError(
                    "ERR_CRYPTO_OPERATION_FAILED",
                    decapsulate ? "Decapsulation failed" : "Encapsulation failed"
                  );
                }
                const out = take();
                if (decapsulate) return deps.toBuffer(out);
                const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
                const [ciphertextLength, sharedKeyLength] = [view.getUint32(0, true), view.getUint32(4, true)];
                const sharedKey = out.slice(8 + ciphertextLength, 8 + ciphertextLength + sharedKeyLength);
                const ciphertextOut = out.slice(8, 8 + ciphertextLength);
                // KEMEncapsulateJob::ToResult: WebCrypto gets { sharedKey, ciphertext } ArrayBuffers.
                if (webCrypto) return { sharedKey: sharedKey.buffer, ciphertext: ciphertextOut.buffer };
                return [deps.toBuffer(sharedKey), deps.toBuffer(ciphertextOut)];
              } finally {
                release();
              }
            });
        } catch (error) {
          release();
          throw error;
        }
      }
      run(): unknown {
        return this.#run();
      }
    };

  return {
    Sign,
    Verify,
    SignJob,
    publicEncrypt: publicKeyCipher(0),
    privateDecrypt: publicKeyCipher(1),
    privateEncrypt: publicKeyCipher(2),
    publicDecrypt: publicKeyCipher(3),
    ECDH,
    ECDHConvertKey(key: unknown, curve: unknown, form: unknown): Uint8Array | string {
      const bytes = deps.bufferBytes(key);
      if (bytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "key is too big");
      if (bytes.byteLength === 0) return "";
      ok(
        openssl.scoped((a) =>
          openssl.call(
            "oc_ecdh_convert_key",
            a.bytes(bytes),
            bytes.byteLength,
            a.string(String(curve)),
            Number(form) >>> 0
          )
        )
      );
      return deps.toBuffer(take());
    },
    DiffieHellman,
    DiffieHellmanGroup,
    DHBitsJob,
    RSACipherJob,
    KEMEncapsulateJob: kemJob(false),
    KEMDecapsulateJob: kemJob(true)
  };
}
