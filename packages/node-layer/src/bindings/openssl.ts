// Calls into native/openssl.cc (OpenSSL and ncrypto in node-native.wasm) for the crypto binding:
// copying arguments into wasm memory, reading the one output buffer, and throwing the errors the glue
// records the way src/crypto's THROW_ERR_* and ThrowCryptoError would.
import type { Native } from "../native.ts";
import { codedError } from "./errors.ts";

/** native/openssl.cc's exports; each mirrors the src/crypto function its comment there names. */
export type OpenSSLExports = {
  readonly oc_malloc: (size: number) => number;
  readonly oc_free: (pointer: number) => void;
  readonly oc_out_ptr: () => number;
  readonly oc_out_len: () => number;
  readonly oc_out_release: () => void;
  readonly oc_error_kind: () => number;
  readonly oc_error_code: () => number;
  readonly oc_error_message: () => number;
  readonly oc_error_openssl: () => number;
  readonly oc_error_stack_size: () => number;
  readonly oc_error_stack: (index: number) => number;
  readonly oc_error_clear: () => void;
  readonly oc_error_lib: (err: number) => number;
  readonly oc_error_reason: (err: number) => number;
  readonly oc_error_lib_id: (err: number) => number;
  readonly oc_clear_errors: () => void;
};

type ErrorClass = ErrorConstructor | TypeErrorConstructor | RangeErrorConstructor;

/** node_errors.h: each code's error class and, for those with one, its predefined message. */
const NODE_ERRORS: Readonly<Record<string, readonly [ErrorClass, string]>> = {
  ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS: [Error, "The selected key encoding is incompatible with the key type"],
  ERR_CRYPTO_INITIALIZATION_FAILED: [Error, "Initialization failed"],
  ERR_CRYPTO_INVALID_AUTH_TAG: [TypeError, "Invalid authentication tag"],
  ERR_CRYPTO_INVALID_COUNTER: [TypeError, "Invalid counter"],
  ERR_CRYPTO_INVALID_CURVE: [TypeError, "Invalid EC curve name"],
  ERR_CRYPTO_INVALID_DIGEST: [TypeError, "Invalid digest"],
  ERR_CRYPTO_INVALID_IV: [TypeError, "Invalid initialization vector"],
  ERR_CRYPTO_INVALID_JWK: [TypeError, "Invalid JWK format"],
  ERR_CRYPTO_INVALID_KEYLEN: [RangeError, "Invalid key length"],
  ERR_CRYPTO_INVALID_KEYPAIR: [RangeError, "Invalid key pair"],
  ERR_CRYPTO_INVALID_KEYTYPE: [RangeError, "Invalid key type"],
  ERR_CRYPTO_INVALID_MAC: [TypeError, ""],
  ERR_CRYPTO_INVALID_MESSAGELEN: [RangeError, "Invalid message length"],
  ERR_CRYPTO_INVALID_SCRYPT_PARAMS: [RangeError, "Invalid scrypt params"],
  ERR_CRYPTO_INVALID_STATE: [Error, "Invalid state"],
  ERR_CRYPTO_INVALID_TAG_LENGTH: [RangeError, "Invalid taglength"],
  ERR_CRYPTO_JWK_UNSUPPORTED_CURVE: [Error, ""],
  ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE: [Error, "Unsupported JWK Key Type."],
  ERR_CRYPTO_OPERATION_FAILED: [Error, "Operation failed"],
  ERR_CRYPTO_UNKNOWN_CIPHER: [Error, "Unknown cipher"],
  ERR_CRYPTO_UNKNOWN_DH_GROUP: [Error, "Unknown DH group"],
  ERR_CRYPTO_UNSUPPORTED_OPERATION: [Error, "Unsupported crypto operation"],
  ERR_CRYPTO_JOB_INIT_FAILED: [Error, "Failed to initialize crypto job config"],
  ERR_INVALID_ARG_TYPE: [TypeError, ""],
  ERR_INVALID_ARG_VALUE: [TypeError, ""],
  ERR_OSSL_EVP_INVALID_DIGEST: [Error, "Invalid digest used"],
  ERR_MISSING_ARGS: [TypeError, ""],
  ERR_MISSING_PASSPHRASE: [TypeError, ""],
  ERR_OUT_OF_RANGE: [RangeError, ""]
};

/** error::Decorate's library names, by ERR_LIB_* number, for the ERR_OSSL_<LIB>_ prefix of `code`. */
const ERR_LIBS: Readonly<Record<number, string>> = {
  2: "SYS",
  3: "BN",
  4: "RSA",
  5: "DH",
  6: "EVP",
  7: "BUF",
  8: "OBJ",
  9: "PEM",
  10: "DSA",
  11: "X509",
  13: "ASN1",
  14: "CONF",
  15: "CRYPTO",
  16: "EC",
  20: "SSL",
  32: "BIO",
  33: "PKCS7",
  34: "X509V3",
  35: "PKCS12",
  36: "RAND",
  37: "DSO",
  38: "ENGINE",
  39: "OCSP",
  40: "UI",
  41: "COMP",
  42: "ECDSA",
  43: "ECDH",
  44: "OSSL_STORE",
  45: "FIPS",
  46: "CMS",
  47: "TS",
  48: "HMAC",
  50: "CT",
  51: "ASYNC",
  52: "KDF",
  53: "SM2",
  128: "USER"
};

/** THROW_ERR_<code>(env, message), with node_errors.h's predefined message when `message` is empty. */
export function nodeError(code: string, message = ""): Error {
  const [type, predefined] = NODE_ERRORS[code] ?? [Error, ""];
  return codedError(type, code, message === "" ? predefined : message);
}

/** Glue calls that read or leave the error queue as it is. */
const KEEPS_ERRORS: ReadonlySet<string> = new Set([
  "oc_job_failed",
  "oc_out_release",
  "oc_free",
  "oc_malloc",
  "oc_err_set_mark",
  "oc_err_pop_to_mark"
]);

/** How deep the instance is in OpenSSL callbacks (TLS), shared by every OpenSSL over it. */
const nesting = new WeakMap<Native, { depth: number }>();

export class OpenSSL {
  readonly native: Native;
  readonly wasm: OpenSSLExports;

  readonly #nesting: { depth: number };

  constructor(native: Native) {
    this.native = native;
    this.wasm = native.exports as unknown as OpenSSLExports;
    let level = nesting.get(native);
    if (level === undefined) nesting.set(native, (level = { depth: 0 }));
    this.#nesting = level;
  }

  /**
   * Runs `fn`, which OpenSSL called back in the middle of an operation, leaving the error queue as
   * it was (MarkPopErrorOnReturn): calls inside it do not clear the queue the outer call reads.
   */
  nested<T>(fn: () => T): T {
    this.call("oc_err_set_mark");
    this.#nesting.depth += 1;
    try {
      return fn();
    } finally {
      this.#nesting.depth -= 1;
      this.call("oc_err_pop_to_mark");
    }
  }

  /**
   * Calls the glue export `name`, which takes and returns wasm32 numbers. An operation starts with an
   * empty OpenSSL error queue, as src/crypto's MarkPopErrorOnReturn and ClearErrorOnReturn leave it;
   * oc_job_failed is the exception, as it reads what the failed call before it queued.
   */
  call(name: `oc_${string}`, ...args: number[]): number {
    const fn = (this.native.exports as unknown as Record<string, ((...values: number[]) => number) | undefined>)[name];
    if (fn === undefined) throw new Error(`node-native.wasm has no ${name}`);
    if (!KEEPS_ERRORS.has(name) && this.#nesting.depth === 0) this.wasm.oc_clear_errors();
    return fn(...args);
  }

  /** Runs `body` with an allocator whose blocks are freed when it returns. */
  scoped<T>(body: (alloc: Allocator) => T): T {
    const blocks: number[] = [];
    const alloc = new Allocator(this, blocks);
    try {
      return body(alloc);
    } finally {
      for (const block of blocks) this.wasm.oc_free(block);
    }
  }

  /** A copy of the glue's output buffer, which is then released. */
  takeOut(): Uint8Array {
    const length = this.wasm.oc_out_len();
    const bytes = length === 0 ? new Uint8Array(0) : this.native.view(this.wasm.oc_out_ptr(), length).slice();
    this.wasm.oc_out_release();
    return bytes;
  }

  cString(pointer: number): string {
    return pointer === 0 ? "" : this.native.cString(pointer);
  }

  /** The error the last call recorded, taken; undefined when it recorded none. */
  takeError(): Error | undefined {
    const { wasm } = this;
    const kind = wasm.oc_error_kind();
    if (kind === 0) return undefined;
    const message = this.cString(wasm.oc_error_message());
    let error: Error;
    if (kind === 1) {
      error = nodeError(this.cString(wasm.oc_error_code()), message);
    } else {
      error = new Error(message);
      const size = wasm.oc_error_stack_size();
      if (size > 0)
        Object.assign(error, {
          opensslErrorStack: Array.from({ length: size }, (_, i) => this.cString(wasm.oc_error_stack(i)))
        });
      if (kind === 2) this.decorate(error, wasm.oc_error_openssl() >>> 0);
    }
    wasm.oc_error_clear();
    return error;
  }

  /** Throws the error the last call recorded, if any. */
  check(): void {
    const error = this.takeError();
    if (error !== undefined) throw error;
  }

  /** Throws the recorded error; for a call whose failure value says one was recorded. */
  fail(): never {
    throw this.takeError() ?? new Error("native/openssl.cc reported a failure without an error");
  }

  /** error::Decorate: library, reason, and an ERR_OSSL_* code from an OpenSSL error. */
  decorate(error: Error, err: number): void {
    if (err === 0) return;
    const library = this.wasm.oc_error_lib(err);
    const reason = this.wasm.oc_error_reason(err);
    const fields: Record<string, string> = {};
    if (library !== 0) fields["library"] = this.cString(library);
    if (reason !== 0) {
      const text = this.cString(reason);
      fields["reason"] = text;
      const lib = ERR_LIBS[this.wasm.oc_error_lib_id(err)];
      const prefix = lib === "SSL" ? "" : "OSSL_";
      fields["code"] = `ERR_${prefix}${lib === undefined ? "" : `${lib}_`}${text.replace(/ /g, "_").toUpperCase()}`;
    }
    Object.assign(error, fields);
  }
}

/** Blocks of wasm memory for one call's arguments. */
export class Allocator {
  readonly #openssl: OpenSSL;
  readonly #blocks: number[];

  constructor(openssl: OpenSSL, blocks: number[]) {
    this.#openssl = openssl;
    this.#blocks = blocks;
  }

  alloc(size: number): number {
    const pointer = this.#openssl.wasm.oc_malloc(Math.max(size, 1));
    if (pointer === 0) throw new RangeError(`node-native.wasm could not allocate ${size} bytes`);
    this.#blocks.push(pointer);
    return pointer;
  }

  /** A copy of `bytes` in wasm memory. */
  bytes(bytes: Uint8Array): number {
    const pointer = this.alloc(bytes.byteLength);
    this.#openssl.native.view(pointer, bytes.byteLength).set(bytes);
    return pointer;
  }

  /** A NUL-terminated UTF-8 copy of `text`. */
  string(text: string): number {
    const bytes = new TextEncoder().encode(text);
    const pointer = this.alloc(bytes.byteLength + 1);
    const view = this.#openssl.native.view(pointer, bytes.byteLength + 1);
    view.set(bytes);
    view[bytes.byteLength] = 0;
    return pointer;
  }

  /** Room for `count` int32s, read back with `ints`. */
  ints(count: number): number {
    return this.alloc(count * 4);
  }

  readInts(pointer: number, count: number): number[] {
    return Array.from({ length: count }, (_, i) => this.#openssl.native.i32(pointer + i * 4));
  }
}
