// internalBinding('crypto'): digests, HMAC, CSPRNG, and timingSafeEqual, as
// src/crypto/crypto_{hash,hmac,random,timing,util}.cc expose them, and secret keys (webcrypto.ts).
// Digest names, aliases, and getHashes are OpenSSL's (native/digest.cc); a digest runs in
// native/crypto.zig when that has it (the ones Zig runs faster in wasm), else in OpenSSL's EVP.
// HMAC is OpenSSL's. Random bytes come from the kernel's getrandom. Ciphers, keys, signatures,
// KDFs, X.509, and TLS contexts are OpenSSL's, in the crypto-*.ts, tls-context.ts, and webcrypto.ts members.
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

/** native/digest.cc's exports called on hot paths, without OpenSSL.call's error-queue reset. */
type DigestExports = {
  readonly oc_dg_info: (md: number, ints: number) => number;
  readonly oc_dg_by_name: (name: number) => number;
  readonly oc_dg_lookup: (name: number, id: number) => number;
  readonly oc_dg_cached: (id: number) => number;
  readonly oc_dg_ctx_update: (ctx: number, data: number, length: number) => number;
  readonly oc_dg_ctx_free: (ctx: number) => void;
  readonly oc_dg_hmac_update: (ctx: number, data: number, length: number) => number;
  readonly oc_dg_hmac_free: (ctx: number) => void;
};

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

/**
 * An EVP_MD: EVP_MD_size, the output length HashInit and OneShotDigest default to, its XOF flag,
 * and the native/crypto.zig algorithm that runs it, if any.
 */
type Digest = { readonly md: number; readonly size: number; readonly length: number; readonly xof: boolean; readonly zig: number | undefined };
/** A running digest: native/crypto.zig's state or an EVP_MD_CTX. */
type DigestState = { readonly zig: boolean; readonly handle: number };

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
  const dg = native.exports as unknown as DigestExports;
  const stateFinalizer = new FinalizationRegistry<DigestState>((state) => (state.zig ? wasm.hash_free(state.handle) : dg.oc_dg_ctx_free(state.handle)));
  const hmacFinalizer = new FinalizationRegistry<number>((ctx) => dg.oc_dg_hmac_free(ctx));

  const zigIds = new Map(String.fromCharCode(...native.view(wasm.hash_names(), wasm.hash_names_len())).split("\0").filter(Boolean).map((name, id) => [name, id] as const));
  const digests = new Map<number, Digest>();
  const scratchInts = native.alloc(12);
  /** The binding's view of an EVP_MD, read once. */
  const describe = (md: number): Digest => {
    let digest = digests.get(md);
    if (digest === undefined) {
      const name = native.cString(dg.oc_dg_info(md, scratchInts));
      digest = { md, size: native.i32(scratchInts), length: native.i32(scratchInts + 4), xof: native.i32(scratchInts + 8) !== 0, zig: zigIds.get(name) };
      digests.set(md, digest);
    }
    return digest;
  };
  /** Digest::FromName (ncrypto::getDigestByName), which has no side effects to repeat. */
  const fromName = new Map<string, Digest | undefined>();
  const digestByName = (name: string): Digest | undefined => {
    if (!fromName.has(name)) {
      const md = openssl.scoped((a) => dg.oc_dg_by_name(a.string(name)));
      fromName.set(name, md === 0 ? undefined : describe(md));
    }
    return fromName.get(name);
  };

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

  /** GetDigestImplementation: the cached EVP_MD by id, else FetchAndMaybeCacheMD by name, recording its id in `cache`. */
  const lookup = (algorithm: unknown, cacheId: unknown, cache: unknown): Digest | undefined => {
    if (typeof cacheId === "number" && cacheId !== -1) return describe(dg.oc_dg_cached(cacheId));
    const name = String(algorithm);
    const md = openssl.scoped((a) => dg.oc_dg_lookup(a.string(name), scratchInts));
    const id = native.i32(scratchInts);
    if (id !== -1 && typeof cache === "object" && cache !== null) Reflect.set(cache, name, id);
    return md === 0 ? undefined : describe(md);
  };

  const newState = (digest: Digest): DigestState => {
    if (digest.zig !== undefined) {
      const handle = wasm.hash_new(digest.zig);
      if (handle === 0) throw new RangeError("node-native.wasm could not allocate a digest");
      return { zig: true, handle };
    }
    const handle = openssl.call("oc_dg_ctx_new", digest.md, 0);
    if (handle === 0) openssl.fail();
    return { zig: false, handle };
  };
  const copyState = (state: DigestState): DigestState => {
    const handle = state.zig ? wasm.hash_copy(state.handle) : openssl.call("oc_dg_ctx_new", 0, state.handle);
    if (handle === 0) {
      if (state.zig) throw new RangeError("node-native.wasm could not allocate a digest");
      openssl.fail();
    }
    return { zig: state.zig, handle };
  };
  const freeState = (state: DigestState): void => (state.zig ? wasm.hash_free(state.handle) : dg.oc_dg_ctx_free(state.handle));
  const update = (state: DigestState, bytes: Uint8Array): boolean => {
    for (let at = 0; at < bytes.byteLength; at += CHUNK) {
      const part = bytes.subarray(at, Math.min(at + CHUNK, bytes.byteLength));
      const pointer = native.copyIn(io, part);
      if (state.zig) wasm.hash_update(state.handle, pointer, part.byteLength);
      else if (dg.oc_dg_ctx_update(state.handle, pointer, part.byteLength) === 0) return false;
    }
    return true;
  };
  /** EVPMDCtxPointer::digestFinal(length): ThrowCryptoError's error when OpenSSL fails. */
  const final = (state: DigestState, length: number): Uint8Array => {
    const out = io.reserve(Math.max(length, 1));
    if (state.zig) wasm.hash_digest(state.handle, out, length);
    else if (openssl.call("oc_dg_ctx_final", state.handle, out, length) === 0) openssl.fail();
    return native.view(out, length).slice();
  };
  /** `length` bytes of the digest of `data`: hashDigest, xofHashDigest, and HashTraits::DeriveBits. */
  const digestOf = (digest: Digest, data: Uint8Array, length: number): Uint8Array => {
    const state = newState(digest);
    try {
      update(state, data);
      return final(state, length);
    } finally {
      freeState(state);
    }
  };

  class Hash {
    readonly #digest: Digest;
    /** Freed once digest() has the result: lib/ refuses update() and copy() after it. */
    #state: DigestState | undefined;
    readonly #length: number;
    #result: Uint8Array | undefined;

    constructor(algorithm: unknown, xofLen: unknown, algorithmId: unknown, cache: unknown) {
      const original = algorithm instanceof Hash ? algorithm : undefined;
      const digest = original === undefined ? lookup(algorithm, algorithmId, cache) : original.#digest;
      if (xofLen !== undefined) check(isUint32(xofLen), "xofLen must be a uint32");
      if (digest === undefined) throw new Error("Digest method not supported");
      // Hash::HashInit: a length other than the digest's is an XOF's alone.
      let length = xofLen === undefined ? digest.length : digest.size;
      if (xofLen !== undefined && xofLen !== length) {
        if (!digest.xof) throw opensslError("030000B2", "digital envelope routines", "not XOF or invalid length", "ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH");
        length = xofLen;
      }
      const from = original === undefined ? undefined : original.#state;
      if (original !== undefined && from === undefined) throw new Error("Digest copy error");
      this.#digest = digest;
      this.#length = length;
      this.#state = from === undefined ? newState(digest) : copyState(from);
      stateFinalizer.register(this, this.#state, this);
    }

    update(data: unknown, encoding: unknown): boolean {
      const bytes = inputBytes(data, encoding);
      return this.#state === undefined ? true : update(this.#state, bytes);
    }

    digest(...args: unknown[]): Uint8Array | string {
      const encoding = args.length >= 1 ? parseEncoding(args[0], "buffer") : "buffer";
      const state = this.#state;
      if (this.#result === undefined && state !== undefined) {
        this.#result = this.#length > 0 ? final(state, this.#length) : new Uint8Array(0);
        // A synchronous loop never lets the registry's cleanup run, so the state goes now.
        stateFinalizer.unregister(this);
        freeState(state);
        this.#state = undefined;
      }
      return encodeOutput(this.#result ?? new Uint8Array(0), encoding);
    }
  }

  class Hmac {
    #ctx = 0;

    init(hmac: unknown, key: unknown): void {
      const name = String(hmac);
      const digest = digestByName(name);
      if (digest === undefined) throw codedError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${name}`);
      const bytes = isBufferSource(key) ? sourceBytes(key) : secretOfKey(key);
      this.#release();
      const ctx = openssl.scoped((a) => openssl.call("oc_dg_hmac_new", digest.md, a.bytes(bytes), bytes.byteLength));
      if (ctx === 0) openssl.fail();
      this.#ctx = ctx;
      hmacFinalizer.register(this, ctx, this);
    }

    update(data: unknown, encoding: unknown): boolean {
      if (this.#ctx === 0) return false;
      const bytes = inputBytes(data, encoding);
      for (let at = 0; at < bytes.byteLength; at += CHUNK) {
        const part = bytes.subarray(at, Math.min(at + CHUNK, bytes.byteLength));
        if (dg.oc_dg_hmac_update(this.#ctx, native.copyIn(io, part), part.byteLength) === 0) return false;
      }
      return true;
    }

    digest(...args: unknown[]): Uint8Array | string {
      const encoding = args.length >= 1 ? parseEncoding(args[0], "buffer") : "buffer";
      if (this.#ctx === 0) return encodeOutput(new Uint8Array(0), encoding);
      const ok = openssl.call("oc_dg_hmac_digest", this.#ctx);
      this.#release();
      if (ok === 0) openssl.fail();
      return encodeOutput(openssl.takeOut(), encoding);
    }

    #release(): void {
      if (this.#ctx === 0) return;
      hmacFinalizer.unregister(this);
      dg.oc_dg_hmac_free(this.#ctx);
      this.#ctx = 0;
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

  const secretKeys = secretKeyMembers(rt, openssl, {
    handleOf: (value) => keys.handleOf(value),
    isBufferSource,
    // HashTraits::AdditionalConfig, then DeriveBits.
    digestJob: (algorithm, lengthBits) => {
      const digest = digestByName(algorithm);
      if (digest === undefined) throw codedError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${algorithm}`);
      let length = digest.size;
      if (isUint32(lengthBits)) {
        length = Math.floor(lengthBits / 8);
        if (length !== digest.size && !digest.xof) throw codedError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", "Digest method not supported");
      }
      return (data) => (length > 0 ? digestOf(digest, data, length) : new Uint8Array(0));
    },
    // HmacTraits::AdditionalConfig, then DeriveBits.
    hmacJob: (algorithm) => {
      if (digestByName(algorithm) === undefined) throw codedError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${algorithm}`);
      return (key, data) => {
        const mac = new Hmac();
        mac.init(algorithm, key);
        mac.update(data, undefined);
        return mac.digest() as Uint8Array;
      };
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
      if (digest === undefined) throw new Error(`Digest method ${String(algorithm)} is not supported`);
      const encoding = isUint32(encodingId) ? (ENCODINGS[encodingId] ?? "hex") : parseEncoding(outputEncoding, "hex");
      let size = digest.xof ? digest.length : digest.size;
      if (length !== undefined) {
        check(isUint32(length), "outputLength must be a uint32");
        if (!digest.xof && length !== digest.size) throw new Error(`Output length ${length} is invalid for ${String(algorithm)}, which does not support XOF`);
        size = length;
      }
      if (size === 0) return encodeOutput(new Uint8Array(0), encoding);
      return encodeOutput(digestOf(digest, typeof input === "string" ? encodeString(input, "utf8") : inputBytes(input, undefined), size), encoding);
    },
    getHashes: (): string[] => {
      openssl.call("oc_dg_hashes");
      return String.fromCharCode(...openssl.takeOut()).split("\0").slice(0, -1);
    },
    getCachedAliases: (): Record<string, number> => {
      openssl.call("oc_dg_cached_aliases");
      const parts = String.fromCharCode(...openssl.takeOut()).split("\0");
      const aliases = Object.create(null) as Record<string, number>;
      for (let i = 0; i + 1 < parts.length; i += 2) aliases[parts[i] ?? ""] = Number(parts[i + 1]);
      return aliases;
    },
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
