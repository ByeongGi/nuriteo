// internalBinding('crypto'): digests, HMAC, CSPRNG, and timingSafeEqual, as
// src/crypto/crypto_{hash,hmac,random,timing,util}.cc expose them, and secret keys (webcrypto.ts).
// Digests run synchronously in node-native.wasm (native/crypto.zig); random bytes come from the
// kernel's getrandom. Ciphers, keys, signatures, KDFs, X.509, and TLS contexts are OpenSSL's,
// in the crypto-*.ts, tls-context.ts, and webcrypto.ts members.
import { ENCODINGS } from "../generated/node-data.ts";
import { NativeBuffer } from "../native.ts";
import type { Native } from "../native.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { bytesOf, decodeBytes, encodeString } from "./buffer.ts";
import { cipherMembers } from "./crypto-cipher.ts";
import { kdfMembers } from "./crypto-kdf.ts";
import { keyMembers } from "./crypto-keys.ts";
import { signMembers } from "./crypto-sign.ts";
import { codedError } from "./errors.ts";
import { OpenSSL } from "./openssl.ts";
import { tlsContextMembers } from "./tls-context.ts";
import { tlsShared } from "./tls-native.ts";
import { provideTlsX509 } from "./tls-wrap.ts";
import { x509Members } from "./crypto-x509.ts";
import { secretKeyMembers } from "./webcrypto.ts";
import { resourceFor } from "./async-wrap.ts";

type Encoding = (typeof ENCODINGS)[number];

/** The values node_crypto.cc defines on the binding, as host Node v24.17.0 reports them. */
export const CRYPTO_BINDING_CONSTANTS: Readonly<Record<string, number>> = {
  kKeyVariantAES_CTR_128: 0, kKeyVariantAES_CTR_192: 1, kKeyVariantAES_CTR_256: 2, kKeyVariantAES_CBC_128: 3, kKeyVariantAES_CBC_192: 4,
  kKeyVariantAES_CBC_256: 5, kKeyVariantAES_GCM_128: 6, kKeyVariantAES_GCM_192: 7, kKeyVariantAES_GCM_256: 8, kKeyVariantAES_KW_128: 9,
  kKeyVariantAES_KW_192: 10, kKeyVariantAES_KW_256: 11, kKeyVariantAES_OCB_128: 12, kKeyVariantAES_OCB_192: 13, kKeyVariantAES_OCB_256: 14,
  kWebCryptoCipherEncrypt: 0, kWebCryptoCipherDecrypt: 1, OPENSSL_EC_NAMED_CURVE: 1, OPENSSL_EC_EXPLICIT_CURVE: 0,
  kWebCryptoKeyFormatRaw: 0, kWebCryptoKeyFormatPKCS8: 1, kWebCryptoKeyFormatSPKI: 2, kWebCryptoKeyFormatJWK: 3,
  EVP_PKEY_ED25519: 1087, EVP_PKEY_ED448: 1088, EVP_PKEY_ML_DSA_44: 1457, EVP_PKEY_ML_DSA_65: 1458, EVP_PKEY_ML_DSA_87: 1459,
  EVP_PKEY_ML_KEM_512: 1454, EVP_PKEY_ML_KEM_768: 1455, EVP_PKEY_ML_KEM_1024: 1456,
  EVP_PKEY_SLH_DSA_SHA2_128F: 1461, EVP_PKEY_SLH_DSA_SHA2_128S: 1460, EVP_PKEY_SLH_DSA_SHA2_192F: 1463, EVP_PKEY_SLH_DSA_SHA2_192S: 1462,
  EVP_PKEY_SLH_DSA_SHA2_256F: 1465, EVP_PKEY_SLH_DSA_SHA2_256S: 1464, EVP_PKEY_SLH_DSA_SHAKE_128F: 1467, EVP_PKEY_SLH_DSA_SHAKE_128S: 1466,
  EVP_PKEY_SLH_DSA_SHAKE_192F: 1469, EVP_PKEY_SLH_DSA_SHAKE_192S: 1468, EVP_PKEY_SLH_DSA_SHAKE_256F: 1471, EVP_PKEY_SLH_DSA_SHAKE_256S: 1470,
  EVP_PKEY_X25519: 1034, EVP_PKEY_X448: 1035, kKeyEncodingPKCS1: 0, kKeyEncodingPKCS8: 1, kKeyEncodingSPKI: 2, kKeyEncodingSEC1: 3,
  kKeyFormatDER: 0, kKeyFormatPEM: 1, kKeyFormatJWK: 2, kKeyFormatRawPublic: 3, kKeyFormatRawPrivate: 4, kKeyFormatRawSeed: 5,
  kKeyTypeSecret: 0, kKeyTypePublic: 1, kKeyTypePrivate: 2, kSigEncDER: 0, kSigEncP1363: 1,
  kKeyVariantRSA_SSA_PKCS1_v1_5: 0, kKeyVariantRSA_PSS: 1, kKeyVariantRSA_OAEP: 2, kSignJobModeSign: 0, kSignJobModeVerify: 1,
  RSA_PKCS1_PSS_PADDING: 6, kCryptoJobAsync: 0, kCryptoJobSync: 1,
  X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT: 1, X509_CHECK_FLAG_NEVER_CHECK_SUBJECT: 32, X509_CHECK_FLAG_NO_WILDCARDS: 2,
  X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS: 4, X509_CHECK_FLAG_MULTI_LABEL_WILDCARDS: 8, X509_CHECK_FLAG_SINGLE_LABEL_SUBDOMAINS: 16,
  kTypeArgon2d: 0, kTypeArgon2i: 1, kTypeArgon2id: 2, kKEMEncapsulate: 0, kKEMDecapsulate: 1
};

const JOB = { async: 0, sync: 1 } as const;
/** Bytes per trip through wasm memory or the kernel's getrandom. */
const CHUNK = 1 << 20;

/**
 * Every name host Node's getHashes() lists, then the other spellings OpenSSL 3 fetches, mapped to
 * the native algorithm. `null` marks a digest Node has that this layer does not implement.
 */
export const DIGEST_NAMES: readonly (readonly [string, string | null, "listed" | "alias"])[] = [
  ["RSA-MD5", "md5", "listed"], ["RSA-RIPEMD160", null, "listed"], ["RSA-SHA1", "sha1", "listed"], ["RSA-SHA1-2", "sha1", "listed"],
  ["RSA-SHA224", "sha224", "listed"], ["RSA-SHA256", "sha256", "listed"], ["RSA-SHA3-224", "sha3-224", "listed"], ["RSA-SHA3-256", "sha3-256", "listed"],
  ["RSA-SHA3-384", "sha3-384", "listed"], ["RSA-SHA3-512", "sha3-512", "listed"], ["RSA-SHA384", "sha384", "listed"], ["RSA-SHA512", "sha512", "listed"],
  ["RSA-SHA512/224", "sha512-224", "listed"], ["RSA-SHA512/256", "sha512-256", "listed"], ["RSA-SM3", null, "listed"],
  ["blake2b512", "blake2b512", "listed"], ["blake2s256", "blake2s256", "listed"],
  ["id-rsassa-pkcs1-v1_5-with-sha3-224", "sha3-224", "listed"], ["id-rsassa-pkcs1-v1_5-with-sha3-256", "sha3-256", "listed"],
  ["id-rsassa-pkcs1-v1_5-with-sha3-384", "sha3-384", "listed"], ["id-rsassa-pkcs1-v1_5-with-sha3-512", "sha3-512", "listed"],
  ["md5", "md5", "listed"], ["md5-sha1", "md5-sha1", "listed"], ["md5WithRSAEncryption", "md5", "listed"], ["ripemd", null, "listed"],
  ["ripemd160", null, "listed"], ["ripemd160WithRSA", null, "listed"], ["rmd160", null, "listed"], ["sha1", "sha1", "listed"],
  ["sha1WithRSAEncryption", "sha1", "listed"], ["sha224", "sha224", "listed"], ["sha224WithRSAEncryption", "sha224", "listed"],
  ["sha256", "sha256", "listed"], ["sha256WithRSAEncryption", "sha256", "listed"], ["sha3-224", "sha3-224", "listed"], ["sha3-256", "sha3-256", "listed"],
  ["sha3-384", "sha3-384", "listed"], ["sha3-512", "sha3-512", "listed"], ["sha384", "sha384", "listed"], ["sha384WithRSAEncryption", "sha384", "listed"],
  ["sha512", "sha512", "listed"], ["sha512-224", "sha512-224", "listed"], ["sha512-224WithRSAEncryption", "sha512-224", "listed"],
  ["sha512-256", "sha512-256", "listed"], ["sha512-256WithRSAEncryption", "sha512-256", "listed"], ["sha512WithRSAEncryption", "sha512", "listed"],
  ["shake128", "shake128", "listed"], ["shake256", "shake256", "listed"], ["sm3", null, "listed"], ["sm3WithRSAEncryption", null, "listed"],
  ["ssl3-md5", "md5", "listed"], ["ssl3-sha1", "sha1", "listed"],
  ["SHA-1", "sha1", "alias"], ["SHA2-224", "sha224", "alias"], ["SHA-224", "sha224", "alias"], ["SHA2-256", "sha256", "alias"], ["SHA-256", "sha256", "alias"],
  ["SHA2-384", "sha384", "alias"], ["SHA-384", "sha384", "alias"], ["SHA2-512", "sha512", "alias"], ["SHA-512", "sha512", "alias"],
  ["SHA2-512/224", "sha512-224", "alias"], ["SHA-512/224", "sha512-224", "alias"], ["SHA512-224", "sha512-224", "alias"],
  ["SHA2-512/256", "sha512-256", "alias"], ["SHA-512/256", "sha512-256", "alias"], ["SHA512-256", "sha512-256", "alias"],
  ["SHAKE-128", "shake128", "alias"], ["SHAKE-256", "shake256", "alias"], ["BLAKE2B-512", "blake2b512", "alias"], ["BLAKE2S-256", "blake2s256", "alias"],
  ["RIPEMD-160", null, "alias"], ["RIPEMD160", null, "alias"], ["MD5-SHA1", "md5-sha1", "alias"]
];

/** node::ParseEncoding: a case-insensitive name, or `fallback` for anything else. */
const ENCODING_NAMES: ReadonlyMap<string, Encoding> = new Map([
  ...ENCODINGS.map((name) => [name, name] as const),
  ["utf-8", "utf8"], ["ucs2", "utf16le"], ["ucs-2", "utf16le"], ["utf-16le", "utf16le"], ["binary", "latin1"]
]);
function parseEncoding(value: unknown, fallback: Encoding): Encoding {
  if (typeof value !== "string") return fallback;
  return ENCODING_NAMES.get(value.toLowerCase()) ?? fallback;
}

/** ThrowCryptoError for an OpenSSL error: its formatted string, with library, reason, and code on the error. */
function opensslError(packed: string, library: string, reason: string, code: string): Error {
  const error = new Error(`error:${packed}:${library}::${reason}`);
  Object.assign(error, { library, reason, code });
  return error;
}

const isView = (value: unknown): value is ArrayBufferView => ArrayBuffer.isView(value);
const isBufferSource = (value: unknown): value is ArrayBufferView | ArrayBufferLike =>
  isView(value) || value instanceof ArrayBuffer || (typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer);
const sourceBytes = (value: ArrayBufferView | ArrayBufferLike): Uint8Array => (isView(value) ? bytesOf(value) : new Uint8Array(value));
const isUint32 = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}

/** A digest the native module implements: its id and sizes. */
type Digest = { readonly id: number; readonly size: number; readonly blockSize: number; readonly xof: boolean };

/**
 * InitCryptoOnce and node.cc's OpenSSL setup, run when crypto is first loaded (Node runs them at
 * process start): --secure-heap cannot set up a secure heap in wasm, which Node reports as it does
 * when CRYPTO_secure_malloc_init fails; an OpenSSL configuration file is not read.
 */
function initCryptoOnce(rt: Runtime): void {
  const option = (name: string): unknown => rt.config.options.get(name);
  const stderr = (text: string): void => {
    const process = Reflect.get(globalThis, "process") as { stderr?: { write?: (text: string) => void } } | undefined;
    process?.stderr?.write?.(text);
  };
  if (Number(option("--secure-heap") ?? 0) !== 0) stderr("Unable to initialize openssl secure heap.\n");
  const explicit = typeof option("--openssl-config") === "string" && option("--openssl-config") !== "" ? String(option("--openssl-config")) : rt.config.env["OPENSSL_CONF"];
  const file = explicit !== undefined && explicit !== "" ? explicit : "/etc/ssl/openssl.cnf";
  let text: string;
  try {
    text = new TextDecoder().decode((requireBuiltin(rt, "fs") as { readFileSync: (path: string) => Uint8Array }).readFileSync(file));
  } catch {
    // CONF_MFLAGS_IGNORE_MISSING_FILE: a missing file is no error.
    return;
  }
  // The default file applies only through its nodejs_conf section (or openssl_conf with --openssl-shared-config).
  const section = option("--openssl-shared-config") === true ? "openssl_conf" : "nodejs_conf";
  if (explicit === undefined || explicit === "") {
    if (!new RegExp(`^\\s*${section}\\s*=`, "m").test(text)) return;
  }
  throw codedError(Error, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED", `the OpenSSL configuration file ${file} is not loaded by the node layer`);
}

export function cryptoBinding(rt: Runtime, native: Native): BindingObject {
  initCryptoOnce(rt);
  const { exports: wasm } = native;
  const io = new NativeBuffer(native);
  const finalizer = new FinalizationRegistry<number>((handle) => wasm.hash_free(handle));

  const nativeNames = String.fromCharCode(...native.view(wasm.hash_names(), wasm.hash_names_len())).split("\0").filter(Boolean);
  const digests = new Map<string, Digest>(
    nativeNames.map((name, id) => [name, { id, size: wasm.hash_digest_size(id), blockSize: wasm.hash_block_size(id), xof: wasm.hash_is_xof(id) !== 0 }])
  );
  /** Lower-cased name to digest; `null` for a name Node knows but this layer lacks. */
  const byName = new Map<string, Digest | null>(
    DIGEST_NAMES.map(([name, target]) => {
      const digest = target === null ? null : digests.get(target);
      if (digest === undefined) throw new Error(`node-native.wasm has no ${target ?? ""} digest`);
      return [name.toLowerCase(), digest] as const;
    })
  );
  const ids = [...digests.values()];

  let fastBuffer: (new (buffer: ArrayBufferLike, offset: number, length: number) => Uint8Array) | undefined;
  const toBuffer = (bytes: Uint8Array): Uint8Array => {
    fastBuffer ??= Reflect.get(Object(requireBuiltin(rt, "internal/buffer")), "FastBuffer") as typeof fastBuffer;
    if (fastBuffer === undefined) throw new Error("internal/buffer has no FastBuffer");
    return new fastBuffer(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  const openssl = new OpenSSL(native);
  const bufferBytes = (value: unknown): Uint8Array => {
    check(isBufferSource(value), "expected an ArrayBuffer or ArrayBufferView");
    return sourceBytes(value);
  };
  const keys = keyMembers(rt, openssl, { bufferBytes, isBufferSource, toBuffer: (bytes) => toBuffer(bytes), fillRandom: (into) => fillRandom(into) });
  /** A secret KeyObjectHandle's or KeyObject's bytes. */
  const secretOfKey = (value: unknown): Uint8Array => {
    const handle = keys.handleOf(value);
    check(handle !== undefined, "expected a KeyObjectHandle");
    return handle.secret;
  };
  /** StringBytes::Encode: a new Buffer for BUFFER, else a string. */
  const encodeOutput = (bytes: Uint8Array, encoding: Encoding): Uint8Array | string => (encoding === "buffer" ? toBuffer(bytes.slice()) : decodeBytes(bytes, encoding));

  /** The bytes Decode<T> hands a hash or HMAC update: a string in its encoding, else the view's bytes. */
  const inputBytes = (data: unknown, encoding: unknown): Uint8Array => {
    if (typeof data === "string") return encodeString(data, parseEncoding(encoding, "utf8"));
    check(isView(data), "data must be a string or an ArrayBufferView");
    return bytesOf(data);
  };

  /** GetDigestImplementation: by cached id when the caller has one, else by name, caching the id. */
  const lookup = (algorithm: unknown, cacheId: unknown, cache: unknown): Digest | null | undefined => {
    if (typeof cacheId === "number" && cacheId !== -1) return ids[cacheId];
    const digest = byName.get(String(algorithm).toLowerCase());
    if (digest === null) throw codedError(Error, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED", `the ${String(algorithm)} digest is not implemented by the node layer`);
    if (digest !== undefined && typeof cache === "object" && cache !== null) Reflect.set(cache, String(algorithm), digest.id);
    return digest;
  };

  const newHandle = (digest: Digest): number => {
    const handle = wasm.hash_new(digest.id);
    if (handle === 0) throw new RangeError("node-native.wasm could not allocate a digest");
    return handle;
  };
  const update = (handle: number, bytes: Uint8Array): void => {
    for (let at = 0; at < bytes.byteLength; at += CHUNK) {
      const part = bytes.subarray(at, Math.min(at + CHUNK, bytes.byteLength));
      wasm.hash_update(handle, native.copyIn(io, part), part.byteLength);
    }
  };
  const final = (handle: number, length: number): Uint8Array => {
    const out = io.reserve(Math.max(length, 1));
    wasm.hash_digest(handle, out, length);
    return native.view(out, length).slice();
  };

  /** The output length HashInit settles on, or an error for a length a fixed-size digest cannot give. */
  const outputLength = (digest: Digest, requested: number | undefined): number => {
    if (requested === undefined || requested === digest.size) return digest.size;
    if (!digest.xof) throw opensslError("030000B2", "digital envelope routines", "not XOF or invalid length", "ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH");
    return requested;
  };

  class Hash {
    readonly #digest: Digest;
    readonly #handle: number;
    readonly #length: number;
    #result: Uint8Array | undefined;

    constructor(algorithm: unknown, xofLen: unknown, algorithmId: unknown, cache: unknown) {
      const original = algorithm instanceof Hash ? algorithm : undefined;
      const digest = original === undefined ? lookup(algorithm, algorithmId, cache) : original.#digest;
      if (xofLen !== undefined) check(isUint32(xofLen), "xofLen must be a uint32");
      if (digest === undefined || digest === null) throw new Error("Digest method not supported");
      this.#digest = digest;
      this.#length = outputLength(digest, xofLen);
      this.#handle = original === undefined ? newHandle(digest) : wasm.hash_copy(original.#handle);
      finalizer.register(this, this.#handle);
    }

    update(data: unknown, encoding: unknown): boolean {
      update(this.#handle, inputBytes(data, encoding));
      return true;
    }

    digest(...args: unknown[]): Uint8Array | string {
      const encoding = args.length >= 1 ? parseEncoding(args[0], "buffer") : "buffer";
      if (this.#result === undefined) this.#result = this.#length > 0 ? final(this.#handle, this.#length) : new Uint8Array(0);
      return encodeOutput(this.#result, encoding);
    }
  }

  class Hmac {
    #digest: Digest | undefined;
    #inner = 0;
    #outerKey: Uint8Array | undefined;

    init(hmac: unknown, key: unknown): void {
      const name = String(hmac);
      const digest = byName.get(name.toLowerCase());
      if (digest === undefined) throw codedError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${name}`);
      if (digest === null) throw codedError(Error, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED", `the ${name} digest is not implemented by the node layer`);
      let block = isBufferSource(key) ? sourceBytes(key) : secretOfKey(key);
      if (block.byteLength > digest.blockSize) {
        const hashed = newHandle(digest);
        update(hashed, block);
        block = final(hashed, digest.size);
        wasm.hash_free(hashed);
      }
      const padded = new Uint8Array(digest.blockSize);
      padded.set(block);
      this.#digest = digest;
      this.#inner = newHandle(digest);
      finalizer.register(this, this.#inner);
      update(this.#inner, padded.map((byte) => byte ^ 0x36));
      this.#outerKey = padded.map((byte) => byte ^ 0x5c);
    }

    update(data: unknown, encoding: unknown): boolean {
      if (this.#digest === undefined) return false;
      update(this.#inner, inputBytes(data, encoding));
      return true;
    }

    digest(...args: unknown[]): Uint8Array | string {
      const encoding = args.length >= 1 ? parseEncoding(args[0], "buffer") : "buffer";
      const digest = this.#digest;
      const outerKey = this.#outerKey;
      if (digest === undefined || outerKey === undefined) return encodeOutput(new Uint8Array(0), encoding);
      if (digest.xof) throw new Error("error:00000000:lib(0)::reason(0)");
      const inner = final(this.#inner, digest.size);
      const outer = newHandle(digest);
      update(outer, outerKey);
      update(outer, inner);
      const mac = final(outer, digest.size);
      wasm.hash_free(outer);
      this.#digest = undefined;
      return encodeOutput(mac, encoding);
    }
  }

  /** ncrypto::CSPRNG: the kernel's getrandom, a frame at a time. */
  const fillRandom = (into: Uint8Array): void => {
    for (let at = 0; at < into.byteLength; ) {
      const bytes = rt.kernel.sys.getrandom(Math.min(into.byteLength - at, CHUNK), 0);
      into.set(bytes, at);
      at += bytes.byteLength;
    }
  };

  class RandomBytesJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #target: Uint8Array;

    constructor(mode: unknown, buffer: unknown, offset: unknown, size: unknown) {
      check(mode === JOB.async || mode === JOB.sync, "mode must be kCryptoJobAsync or kCryptoJobSync");
      check(isBufferSource(buffer), "buffer must be an ArrayBuffer or ArrayBufferView");
      check(isUint32(offset) && isUint32(size), "offset and size must be uint32");
      const bytes = sourceBytes(buffer);
      check(offset + size <= bytes.byteLength, "range out of bounds");
      this.#mode = mode;
      this.#target = bytes.subarray(offset, offset + size);
    }

    run(): [undefined, undefined] | undefined {
      if (this.#mode === JOB.sync) {
        fillRandom(this.#target);
        return [undefined, undefined];
      }
      const resource = resourceFor(this);
      rt.loop.post(() => {
        fillRandom(this.#target);
        rt.loop.callback(resource, () => {
          const ondone = this.ondone;
          if (typeof ondone === "function") Reflect.apply(ondone, this, [undefined, undefined]);
        });
      });
      return undefined;
    }
  }

  const digestOf = (algorithm: string, data: Uint8Array, length: number | undefined): Uint8Array => {
    const digest = lookup(algorithm, -1, undefined);
    if (digest === undefined || digest === null) throw new Error(`Digest method ${algorithm} is not supported`);
    const handle = newHandle(digest);
    try {
      update(handle, data);
      return final(handle, outputLength(digest, length));
    } finally {
      wasm.hash_free(handle);
    }
  };
  const secretKeys = secretKeyMembers(rt, openssl, {
    handleOf: (value) => keys.handleOf(value),
    isBufferSource,
    digest: digestOf,
    hmac: (algorithm, key, data) => {
      const mac = new Hmac();
      mac.init(algorithm, key);
      mac.update(data, undefined);
      return mac.digest() as Uint8Array;
    },
    bytes: (source) => {
      check(isBufferSource(source), "data must be an ArrayBuffer or ArrayBufferView");
      return sourceBytes(source);
    }
  });

  const ciphers = cipherMembers(openssl, {
    secretKeyBytes: (value) => (isBufferSource(value) ? sourceBytes(value) : secretOfKey(value)),
    bufferBytes,
    inputBytes,
    toBuffer,
    deprecate: (message, code) => {
      const process = Reflect.get(globalThis, "process") as { emitWarning?: (message: string, type: string, code: string) => void } | undefined;
      process?.emitWarning?.(message, "DeprecationWarning", code);
    }
  });

  const kdfs = kdfMembers(rt, openssl, {
    bufferBytes,
    secretOf: secretOfKey
  });
  const signs = signMembers(rt, openssl, keys, { bufferBytes, inputBytes, toBuffer });
  const x509 = x509Members(openssl, keys, { bufferBytes, toBuffer });
  const tls = tlsShared(rt, native);
  provideTlsX509(tls, { legacyOf: x509.legacyOf, certificate: (pointer, issuer) => new x509.X509Certificate(pointer, issuer as InstanceType<typeof x509.X509Certificate> | undefined) });
  /** crypto_spkac.cc: an empty input gives "", as does a challenge or key that cannot be read. */
  const spkacMembers = (): Record<string, unknown> => {
    const spkac = (which: number, input: unknown): Uint8Array | number | undefined => {
      const bytes = bufferBytes(input);
      if (bytes.byteLength === 0) return undefined;
      if (bytes.byteLength > 0x7fffffff) throw codedError(RangeError, "ERR_OUT_OF_RANGE", "spkac is too large");
      const result = openssl.scoped((a) => openssl.call("oc_spkac", which, a.bytes(bytes), bytes.byteLength));
      return which === 0 ? result : result === 0 ? undefined : openssl.takeOut();
    };
    return {
      certVerifySpkac: (input: unknown): boolean | string => {
        const result = spkac(0, input);
        return result === undefined ? "" : result === 1;
      },
      certExportPublicKey: (input: unknown): Uint8Array | string => {
        const result = spkac(1, input);
        return result instanceof Uint8Array ? toBuffer(result) : "";
      },
      certExportChallenge: (input: unknown): Uint8Array | string => {
        const result = spkac(2, input);
        return result instanceof Uint8Array ? toBuffer(result) : "";
      }
    };
  };

  return {
    ...CRYPTO_BINDING_CONSTANTS,
    ...ciphers,
    ...kdfs,
    ...tlsContextMembers(rt, tls, { bufferBytes, toBuffer }),
    ...keys.members,
    ...secretKeys,
    ...signs,
    ...x509.members,
    Hash,
    Hmac,
    RandomBytesJob,
    oneShotDigest(...args: unknown[]): Uint8Array | string {
      check(args.length === 7, "oneShotDigest takes 7 arguments");
      const [algorithm, algorithmId, cache, input, outputEncoding, encodingId, length] = args;
      const digest = lookup(algorithm, algorithmId, cache);
      if (digest === undefined || digest === null) throw new Error(`Digest method ${String(algorithm)} is not supported`);
      const encoding = isUint32(encodingId) ? (ENCODINGS[encodingId] ?? "hex") : parseEncoding(outputEncoding, "hex");
      let size = digest.size;
      if (length !== undefined) {
        check(isUint32(length), "outputLength must be a uint32");
        if (!digest.xof && length !== digest.size) throw new Error(`Output length ${length} is invalid for ${String(algorithm)}, which does not support XOF`);
        size = length;
      }
      if (size === 0) return encodeOutput(new Uint8Array(0), encoding);
      const handle = newHandle(digest);
      try {
        update(handle, typeof input === "string" ? encodeString(input, "utf8") : inputBytes(input, undefined));
        return encodeOutput(final(handle, size), encoding);
      } finally {
        wasm.hash_free(handle);
      }
    },
    getHashes: (): string[] => DIGEST_NAMES.filter(([, target, kind]) => target !== null && kind === "listed").map(([name]) => name),
    getCachedAliases: (): Record<string, number> => Object.create(null) as Record<string, number>,
    timingSafeEqual(buf1: unknown, buf2: unknown): boolean {
      if (!isBufferSource(buf1)) throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", 'The "buf1" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.');
      if (!isBufferSource(buf2)) throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", 'The "buf2" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.');
      const a = sourceBytes(buf1);
      const b = sourceBytes(buf2);
      if (a.byteLength !== b.byteLength) throw codedError(RangeError, "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH", "Input buffers must have the same byte length");
      let difference = 0;
      for (let i = 0; i < a.byteLength; i += 1) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
      return difference === 0;
    },
    // DataPointer::SecureAlloc falls back to the ordinary heap when the secure heap is not set up,
    // which it never is here (OPENSSL_NO_SECURE_MEMORY: wasm has no mlock or guard pages).
    secureBuffer: (size: unknown): Uint8Array => new Uint8Array(Number(size)),
    secureHeapUsed: (): bigint => 0n,
    getFipsCrypto: (): number => openssl.call("oc_fips_enabled"),
    setFipsCrypto(enable: unknown): void {
      if (openssl.call("oc_set_fips", enable ? 1 : 0) === 0) openssl.fail();
    },
    ...spkacMembers(),
    // tls.js starts reading the system CA store at load; there is none to read yet.
    startLoadingCertificatesOffThread: (): void => {},
    testFipsCrypto: (): boolean => false,
    /** SSLPointer::getSecurityLevel: the level a default SSL_CTX gets. */
    getOpenSSLSecLevelCrypto(): number {
      const level = openssl.call("oc_ssl_security_level");
      if (level < 0) throw new Error("getOpenSSLSecLevel");
      return level;
    },
    /**
     * SetEngine: EnginePointer::getEngineByName(id).setAsDefault(flags). No engine can load here
     * (no dlopen in wasm), so for any id but a built-in one this is false and lib/ throws
     * ERR_CRYPTO_ENGINE_UNKNOWN, as Node does for an engine it cannot find.
     */
    setEngine(id: unknown, flags: unknown): boolean {
      check(typeof id === "string", "setEngine takes a string id");
      return openssl.scoped((a) => openssl.call("oc_engine", a.string(id), Number(flags) >>> 0)) === 1;
    }
  };
}
