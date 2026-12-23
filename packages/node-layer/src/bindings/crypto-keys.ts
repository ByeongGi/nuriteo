// internalBinding('crypto'), key objects: KeyObjectHandle, createNativeKeyObjectClass, and the key
// pair generation jobs, as src/crypto/crypto_{keys,keygen,rsa,ec,dh,dsa,ml_dsa}.cc expose them. Secret
// keys are their bytes here; public and private keys are OpenSSL EVP_PKEYs in node-native.wasm
// (native/openssl.cc's KeyData), freed when their handle is collected. Post-quantum keys (ML-DSA,
// ML-KEM, SLH-DSA) are native/pqc.cc's, which also owns their ids.
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { JOB, jobMode, runJob, ThrowFromRun } from "./crypto-job.ts";
import { codedError } from "./errors.ts";
import { nodeError } from "./openssl.ts";
import type { Allocator, OpenSSL } from "./openssl.ts";

export const KEY_TYPE = { secret: 0, public: 1, private: 2 } as const;
const KEY_FORMAT = { der: 0, pem: 1, jwk: 2, rawPublic: 3, rawPrivate: 4, rawSeed: 5, store: 6 } as const;
const EVP_PKEY = {
  RSA: 6,
  RSA2: 19,
  RSA_PSS: 912,
  DSA: 116,
  DH: 28,
  EC: 408,
  ED25519: 1087,
  ED448: 1088,
  X25519: 1034,
  X448: 1035
} as const;

/** GetAsymmetricKeyType's names; post-quantum ones come from native/pqc.cc. */
const KEY_TYPE_NAMES: ReadonlyMap<number, string> = new Map([
  [EVP_PKEY.RSA, "rsa"],
  [EVP_PKEY.RSA_PSS, "rsa-pss"],
  [EVP_PKEY.DSA, "dsa"],
  [EVP_PKEY.DH, "dh"],
  [EVP_PKEY.EC, "ec"],
  [EVP_PKEY.ED25519, "ed25519"],
  [EVP_PKEY.ED448, "ed448"],
  [EVP_PKEY.X25519, "x25519"],
  [EVP_PKEY.X448, "x448"]
]);

type Family = "other" | "eddsa" | "xdh" | "mldsa" | "mlkem" | "slhdsa";
/** ncrypto::KeyAlgorithm: its canonical name, family, whether it has a key type name, and its EVP_PKEY id. */
export type KeyAlgorithm = {
  readonly name: string;
  readonly family: Family;
  readonly keyTypeName: string | undefined;
  readonly id: number;
};
const algorithm = (name: string, family: Family, id: number, hasKeyType = true): KeyAlgorithm => ({
  name,
  family,
  id,
  keyTypeName: hasKeyType ? name.toLowerCase() : undefined
});
/** ncrypto's kKeyAlgorithms, in its order. All are available in the layer's OpenSSL 3.5. */
export const KEY_ALGORITHMS: readonly KeyAlgorithm[] = [
  algorithm("RSA", "other", EVP_PKEY.RSA),
  algorithm("RSA-PSS", "other", EVP_PKEY.RSA_PSS),
  algorithm("DSA", "other", EVP_PKEY.DSA),
  algorithm("DH", "other", EVP_PKEY.DH),
  algorithm("EC", "other", EVP_PKEY.EC),
  algorithm("Ed25519", "eddsa", EVP_PKEY.ED25519),
  algorithm("Ed448", "eddsa", EVP_PKEY.ED448),
  algorithm("X25519", "xdh", EVP_PKEY.X25519),
  algorithm("X448", "xdh", EVP_PKEY.X448),
  algorithm("SM2", "other", 1172, false),
  algorithm("ML-DSA-44", "mldsa", 1457),
  algorithm("ML-DSA-65", "mldsa", 1458),
  algorithm("ML-DSA-87", "mldsa", 1459),
  algorithm("ML-KEM-512", "mlkem", 1454),
  algorithm("ML-KEM-768", "mlkem", 1455),
  algorithm("ML-KEM-1024", "mlkem", 1456),
  algorithm("SLH-DSA-SHA2-128f", "slhdsa", 1461),
  algorithm("SLH-DSA-SHA2-128s", "slhdsa", 1460),
  algorithm("SLH-DSA-SHA2-192f", "slhdsa", 1463),
  algorithm("SLH-DSA-SHA2-192s", "slhdsa", 1462),
  algorithm("SLH-DSA-SHA2-256f", "slhdsa", 1465),
  algorithm("SLH-DSA-SHA2-256s", "slhdsa", 1464),
  algorithm("SLH-DSA-SHAKE-128f", "slhdsa", 1467),
  algorithm("SLH-DSA-SHAKE-128s", "slhdsa", 1466),
  algorithm("SLH-DSA-SHAKE-192f", "slhdsa", 1469),
  algorithm("SLH-DSA-SHAKE-192s", "slhdsa", 1468),
  algorithm("SLH-DSA-SHAKE-256f", "slhdsa", 1471),
  algorithm("SLH-DSA-SHAKE-256s", "slhdsa", 1470)
];
/** KeyAlgorithm::FromName: a canonical name, ignoring ASCII case. */
export const keyAlgorithmFromName = (name: string): KeyAlgorithm | undefined => {
  const lower = name.toLowerCase();
  return KEY_ALGORITHMS.find((entry) => entry.name.toLowerCase() === lower);
};
export const isPqc = (entry: KeyAlgorithm): boolean =>
  entry.family === "mldsa" || entry.family === "mlkem" || entry.family === "slhdsa";
export const isOkp = (entry: KeyAlgorithm): boolean => entry.family === "eddsa" || entry.family === "xdh";
/** KeyAlgorithm::seedSize. */
const seedSize = (entry: KeyAlgorithm): number => (entry.family === "mldsa" ? 32 : entry.family === "mlkem" ? 64 : 0);

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}

const HEX = /^[0-9a-f]*$/;
const hexBytes = (hex: string): Uint8Array => {
  check(HEX.test(hex) && hex.length % 2 === 0, "hex");
  return Uint8Array.from({ length: hex.length / 2 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
};

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES: ReadonlyMap<string, number> = new Map([
  ...[...BASE64_ALPHABET].map((char, i) => [char, i] as const),
  ["-", 62],
  ["_", 63]
]);

/** StringBytes::Write with BASE64: either alphabet, unknown characters skipped, stopping at padding. */
export function decodeBase64(text: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of text) {
    if (char === "=") break;
    const digit = BASE64_VALUES.get(char);
    if (digit === undefined) continue;
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** StringBytes::Encode with BASE64URL: no padding. */
export function encodeBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const [a = 0, b = 0, c = 0] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    const n = (a << 16) | (b << 8) | c;
    const chars = [(n >> 18) & 63, (n >> 12) & 63, (n >> 6) & 63, n & 63].map((digit) => BASE64_ALPHABET[digit] ?? "");
    text += chars.slice(0, Math.min(4, bytes.length - i + 1)).join("");
  }
  return text.replace(/\+/g, "-").replace(/\//g, "_");
}

/** native/openssl.cc's Props: name, tag ('s' string, 'n' number, 'x' hex bytes), and value, NUL-separated. */
export function readProps(bytes: Uint8Array): [string, "s" | "n" | "x", string][] {
  const parts = new TextDecoder().decode(bytes).split("\0");
  const props: [string, "s" | "n" | "x", string][] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const name = parts[i] ?? "";
    const tagged = parts[i + 1] ?? "";
    const tag = tagged[0];
    check(tag === "s" || tag === "n" || tag === "x", "props tag");
    props.push([name, tag, tagged.slice(1)]);
  }
  return props;
}

export type KeyDeps = {
  /** ArrayBufferOrViewContents: a buffer source's bytes. */
  readonly bufferBytes: (value: unknown) => Uint8Array;
  readonly isBufferSource: (value: unknown) => boolean;
  readonly toBuffer: (bytes: Uint8Array) => Uint8Array;
  readonly fillRandom: (into: Uint8Array) => void;
};

/** A key a call uses: its KeyData pointer, and whether the call parsed it and must free it. */
/** kKeyEncodingSPKI. */
const SPKI_TYPE = 2;
/** The last arc of 2.16.840.1.101.3.4.3.x (ML-DSA, SLH-DSA) and 2.16.840.1.101.3.4.4.x (ML-KEM). */
const NIST_SIG_OIDS = new Map<number, string>([
  [17, "ml-dsa-44"],
  [18, "ml-dsa-65"],
  [19, "ml-dsa-87"],
  ...[
    "sha2-128s",
    "sha2-128f",
    "sha2-192s",
    "sha2-192f",
    "sha2-256s",
    "sha2-256f",
    "shake-128s",
    "shake-128f",
    "shake-192s",
    "shake-192f",
    "shake-256s",
    "shake-256f"
  ].map((name, index): [number, string] => [20 + index, `slh-dsa-${name}`])
]);
const NIST_KEM_OIDS = new Map<number, string>([
  [1, "ml-kem-512"],
  [2, "ml-kem-768"],
  [3, "ml-kem-1024"]
]);

export type KeyArg = {
  readonly key: number;
  readonly owned: boolean;
  readonly handle: KeyObjectHandleLike | undefined;
};

export type KeyObjectHandleLike = {
  readonly keyType: number;
  readonly secret: Uint8Array;
  readonly key: number;
};

export type Keys = ReturnType<typeof keyMembers>;

export function keyMembers(rt: Runtime, openssl: OpenSSL, deps: KeyDeps) {
  const finalizer = new FinalizationRegistry<number>((key) => openssl.call("oc_key_free", key));
  const take = (): Uint8Array => openssl.takeOut();
  /** A glue result of 0 means the glue recorded the error to throw. */
  const ok = (result: number): void => {
    if (result === 0) openssl.fail();
  };

  /** ByteSource::FromStringOrBuffer. */
  const stringOrBuffer = (value: unknown): Uint8Array =>
    typeof value === "string" ? new TextEncoder().encode(value) : deps.bufferBytes(value);

  class KeyObjectHandle implements KeyObjectHandleLike {
    #type: number = KEY_TYPE.secret;
    #secret: Uint8Array | undefined;
    #key = 0;

    static fromSecret(bytes: Uint8Array): KeyObjectHandle {
      const handle = new KeyObjectHandle();
      handle.#secret = bytes;
      return handle;
    }

    /** KeyObjectHandle::Create over a KeyData the handle now owns. */
    static fromKey(key: number): KeyObjectHandle {
      const handle = new KeyObjectHandle();
      handle.#adopt(key);
      return handle;
    }

    #adopt(key: number): void {
      if (this.#key !== 0) {
        finalizer.unregister(this);
        openssl.call("oc_key_free", this.#key);
      }
      this.#key = key;
      this.#secret = undefined;
      this.#type = openssl.call("oc_key_type", key);
      finalizer.register(this, key, this);
    }

    /** Takes a parsed key argument: owned KeyData as is, a borrowed one shared. */
    #adoptArg(arg: KeyArg, type?: number): void {
      if (!arg.owned) {
        this.#adopt(openssl.call("oc_key_share", arg.key, type ?? openssl.call("oc_key_type", arg.key)));
        return;
      }
      this.#adopt(
        type === undefined || openssl.call("oc_key_type", arg.key) === type ? arg.key : shareAndFree(arg.key, type)
      );
    }

    get keyType(): number {
      return this.#type;
    }

    get secret(): Uint8Array {
      check(this.#secret !== undefined, "a secret key was expected");
      return this.#secret;
    }

    get key(): number {
      check(this.#key !== 0, "an asymmetric key was expected");
      return this.#key;
    }

    /** addRefWithType: a new handle over the same EVP_PKEY. */
    withType(type: number): KeyObjectHandle {
      return KeyObjectHandle.fromKey(openssl.call("oc_key_share", this.key, type));
    }

    /** KeyObjectHandle::Create(env, data): another handle over the same key data. */
    share(): KeyObjectHandle {
      return this.#type === KEY_TYPE.secret ? KeyObjectHandle.fromSecret(this.secret) : this.withType(this.#type);
    }

    /**
     * KeyObjectHandle::Init: (kKeyTypeSecret, bytes), (kKeyTypeSecret, jwk, kKeyFormatJWK, ...), or a
     * public or private key from five slots (data, format, type, passphrase, namedCurve): raw, JWK
     * (returning the key type), an OpenSSL STORE URI, PEM or DER bytes, or a KeyObjectHandle.
     */
    init(type: unknown, ...args: unknown[]): number | undefined {
      check(type === KEY_TYPE.secret || type === KEY_TYPE.public || type === KEY_TYPE.private, "init key type");
      if (type === KEY_TYPE.secret) {
        if (args.length === 4 && args[1] === KEY_FORMAT.jwk) {
          check(typeof args[0] === "object" && args[0] !== null, "a JWK object");
          const k = (args[0] as Record<string, unknown>)["k"];
          if (typeof k !== "string") throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK secret key format");
          this.#secret = decodeBase64(k);
        } else {
          check(args.length === 1, "init(kKeyTypeSecret) takes the key bytes");
          this.#secret = deps.bufferBytes(args[0]).slice();
        }
        this.#type = KEY_TYPE.secret;
        return undefined;
      }
      check(args.length === 5, "init takes six arguments for an asymmetric key");
      const format = args[1];
      if (format === KEY_FORMAT.rawPublic || format === KEY_FORMAT.rawPrivate || format === KEY_FORMAT.rawSeed) {
        const key = importRawKey(args, 0);
        this.#adoptArg({ key, owned: true, handle: undefined }, type === KEY_TYPE.public ? KEY_TYPE.public : undefined);
        return undefined;
      }
      if (format === KEY_FORMAT.jwk) {
        check(typeof args[0] === "object" && args[0] !== null, "a JWK object");
        const key = importJwk(args[0] as Record<string, unknown>);
        const imported = openssl.call("oc_key_type", key);
        if (type === KEY_TYPE.private && imported === KEY_TYPE.public) {
          openssl.call("oc_key_free", key);
          throw nodeError("ERR_CRYPTO_INVALID_JWK", "JWK does not contain private key material");
        }
        this.#adoptArg({ key, owned: true, handle: undefined }, type === KEY_TYPE.public ? KEY_TYPE.public : undefined);
        return this.#type;
      }
      if (type === KEY_TYPE.private) {
        this.#adoptArg(parsePrivate(args, 0, false));
        return undefined;
      }
      // addRefWithType(kKeyTypePublic): a private key given here becomes its public half.
      this.#adoptArg(parsePublicOrPrivate(args, 0), KEY_TYPE.public);
      return undefined;
    }

    getKeyType(): number {
      return this.#type;
    }

    getSymmetricKeySize(): number {
      return this.secret.byteLength;
    }

    /** EVPKeyPointer::getKeyTypeName: the algorithm's lowercase name, undefined for one without (SM2) or none. */
    getAsymmetricKeyType(): string | undefined {
      const id = openssl.call("oc_key_id", this.key);
      return (
        KEY_TYPE_NAMES.get(id) ??
        KEY_ALGORITHMS.find((entry) => entry.id === id)?.keyTypeName ??
        pqcTypeName(id) ??
        this.#typeFromSpki()
      );
    }

    /**
     * A decoded ML-DSA, ML-KEM or SLH-DSA key can lack a legacy id (EVP_PKEY_get_id is -1 for a
     * provider-only key), so name it by its SubjectPublicKeyInfo's algorithm OID, as ncrypto's
     * KeyAlgorithm lookup by type name does.
     */
    #typeFromSpki(): string | undefined {
      if (openssl.call("oc_key_export_public", this.key, KEY_FORMAT.der, SPKI_TYPE, 4) === 0) {
        openssl.call("oc_clear_errors");
        return undefined;
      }
      const der = take();
      const prefix = [0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04];
      for (let i = 0; i + prefix.length + 2 <= der.byteLength; i += 1) {
        if (!prefix.every((byte, j) => der[i + j] === byte)) continue;
        const [arc, leaf] = [der[i + prefix.length]!, der[i + prefix.length + 1]!];
        return arc === 3 ? NIST_SIG_OIDS.get(leaf) : arc === 4 ? NIST_KEM_OIDS.get(leaf) : undefined;
      }
      return undefined;
    }

    checkEcKeyData(): boolean {
      return openssl.call("oc_key_check_ec", this.key) === 1;
    }

    export(...args: unknown[]): unknown {
      if (this.#type === KEY_TYPE.secret) return deps.toBuffer(this.secret.slice());
      if (this.#type === KEY_TYPE.public) return encodePublic(this, publicEncoding(args, 0, false));
      return encodePrivate(this, privateEncoding(args, 0, false));
    }

    exportJwk(target: Record<string, unknown>, handleRsaPss: unknown): Record<string, unknown> {
      if (this.#type === KEY_TYPE.secret) {
        Object.defineProperty(target, "kty", { value: "oct", writable: true, enumerable: true, configurable: true });
        Object.defineProperty(target, "k", {
          value: encodeBase64Url(this.secret),
          writable: true,
          enumerable: true,
          configurable: true
        });
        return target;
      }
      ok(openssl.call("oc_key_export_jwk", this.key, handleRsaPss === true ? 1 : 0));
      for (const [name, tag, value] of readProps(take())) {
        Object.defineProperty(target, name, {
          value: tag === "x" ? encodeBase64Url(hexBytes(value)) : value,
          writable: true,
          enumerable: true,
          configurable: true
        });
      }
      return target;
    }

    keyDetail(target: Record<string, unknown>): Record<string, unknown> {
      if (this.#type === KEY_TYPE.secret) {
        target["length"] = this.secret.byteLength * 8;
        return target;
      }
      ok(openssl.call("oc_key_detail", this.key));
      for (const [name, tag, value] of readProps(take())) {
        target[name] = tag === "n" ? Number(value) : tag === "x" ? hexBytes(value).buffer : value;
      }
      return target;
    }

    equals(other: unknown): boolean {
      check(other instanceof KeyObjectHandle, "equals takes a KeyObjectHandle");
      check(this.#type === other.#type, "equals compares keys of one type");
      if (this.#type === KEY_TYPE.secret) {
        const [a, b] = [this.secret, other.secret];
        if (a.byteLength !== b.byteLength) return false;
        let difference = 0;
        for (let i = 0; i < a.byteLength; i += 1) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
        return difference === 0;
      }
      const result = openssl.call("oc_key_equals", this.key, other.key);
      if (result === -2) throw nodeError("ERR_CRYPTO_UNSUPPORTED_OPERATION");
      return result === 1;
    }

    rawPublicKey(): Uint8Array {
      if (openssl.call("oc_key_raw", this.key, 0) === 0) {
        const fallback = pqcPublicFromSpki(this.key);
        if (fallback === undefined) openssl.fail();
        openssl.call("oc_clear_errors");
        return deps.toBuffer(fallback);
      }
      return deps.toBuffer(take());
    }

    rawPrivateKey(): Uint8Array {
      ok(openssl.call("oc_key_raw", this.key, 1));
      return deps.toBuffer(take());
    }

    exportECPublicRaw(form: unknown): Uint8Array {
      ok(openssl.call("oc_key_ec_raw", this.key, 0, Number(form)));
      return deps.toBuffer(take());
    }

    exportECPrivateRaw(): Uint8Array {
      ok(openssl.call("oc_key_ec_raw", this.key, 1, 0));
      return deps.toBuffer(take());
    }

    /** ExportECPrivatePkcs8: Ec::ExportPrivatePkcs8, the key as unencrypted PKCS#8 DER with its public point. */
    exportECPrivatePkcs8(): Uint8Array {
      check(this.#type === KEY_TYPE.private, "exportECPrivatePkcs8 takes a private key");
      if (openssl.call("oc_key_id", this.key) !== EVP_PKEY.EC)
        throw nodeError("ERR_CRYPTO_OPERATION_FAILED", "Failed to export EC private key");
      if (openssl.call("oc_key_export_private", this.key, KEY_FORMAT.der, 1, 0, 0, -1) === 0) {
        openssl.call("oc_error_clear");
        throw nodeError("ERR_CRYPTO_OPERATION_FAILED", "Failed to export EC private key");
      }
      return deps.toBuffer(take());
    }

    rawSeed(): Uint8Array {
      check(this.#type === KEY_TYPE.private, "rawSeed takes a private key");
      ok(openssl.call("oc_key_raw_seed", this.key));
      return deps.toBuffer(take());
    }
  }

  /** native/pqc.cc's GetAsymmetricKeyType names, for post-quantum key ids only. */
  /**
   * The raw public key of an ML-DSA, ML-KEM or SLH-DSA key, read from its SubjectPublicKeyInfo's
   * BIT STRING (FIPS 203/204/205 keys go there as is). The glue's raw export keys off
   * EVP_PKEY_get_id, which is -1 for a decoded provider key; undefined when this is no such key.
   */
  const pqcPublicFromSpki = (key: number): Uint8Array | undefined => {
    if (openssl.call("oc_key_export_public", key, KEY_FORMAT.der, SPKI_TYPE, 4) === 0) {
      openssl.call("oc_clear_errors");
      return undefined;
    }
    const der = take();
    let at = 0;
    const header = (): { tag: number; length: number } => {
      const tag = der[at++]!;
      let length = der[at++]!;
      if (length & 0x80) {
        const count = length & 0x7f;
        length = 0;
        for (let i = 0; i < count; i += 1) length = length * 256 + der[at++]!;
      }
      return { tag, length };
    };
    if (header().tag !== 0x30) return undefined;
    const algorithm = header();
    if (algorithm.tag !== 0x30) return undefined;
    const oid = der.subarray(at, at + algorithm.length);
    const nist = [0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04];
    if (!nist.every((byte, i) => oid[i] === byte) || (oid[9] !== 3 && oid[9] !== 4)) return undefined;
    at += algorithm.length;
    const bits = header();
    if (bits.tag !== 0x03 || der[at] !== 0) return undefined;
    return der.slice(at + 1, at + bits.length);
  };

  const pqcTypeName = (id: number): string | undefined => {
    const name = openssl.call("oc_pqc_type_name", id);
    return name === 0 ? undefined : openssl.cString(name);
  };

  const shareAndFree = (key: number, type: number): number => {
    const shared = openssl.call("oc_key_share", key, type);
    openssl.call("oc_key_free", key);
    return shared;
  };

  /** The handles NativeKeyObjects wrap: a KeyObject is its NativeKeyObject, which C++ unwraps to the handle's data. */
  const nativeHandles = new WeakMap<object, KeyObjectHandle>();

  /** ASSIGN_OR_RETURN_UNWRAP for a KeyObjectHandle or a KeyObject. */
  const handleOf = (value: unknown): KeyObjectHandle | undefined => {
    if (value instanceof KeyObjectHandle) return value;
    if (typeof value === "object" && value !== null) return nativeHandles.get(value);
    return undefined;
  };

  /** One side of GetPrivateKeyEncodingFromJs / GetPublicKeyEncodingFromJs: the parsed JS arguments. */
  type Encoding = {
    readonly keyObject: boolean;
    readonly format: number;
    readonly type: number;
    readonly ecPointForm: number;
    readonly cipher: string | undefined;
    readonly passphrase: Uint8Array | undefined;
  };

  /** GetKeyFormatAndTypeFromJs; `generate` for kKeyContextGenerate. Consumes two slots. */
  const formatAndType = (args: readonly unknown[], at: number, generate: boolean): Encoding => {
    if (args[at] === undefined) {
      check(generate && args[at + 1] === undefined, "key encoding");
      return {
        keyObject: true,
        format: KEY_FORMAT.der,
        type: 1,
        ecPointForm: 4,
        cipher: undefined,
        passphrase: undefined
      };
    }
    const format = args[at];
    check(typeof format === "number", "key format");
    let type = 1;
    let ecPointForm = 4;
    const second = args[at + 1];
    if (format === KEY_FORMAT.rawPublic || format === KEY_FORMAT.rawPrivate || format === KEY_FORMAT.rawSeed) {
      if (typeof second === "number") ecPointForm = second;
    } else if (typeof second === "number") {
      type = second;
    } else {
      type = 0;
    }
    return { keyObject: false, format, type, ecPointForm, cipher: undefined, passphrase: undefined };
  };

  /** GetPublicKeyEncodingFromJs: two slots. */
  const publicEncoding = (args: readonly unknown[], at: number, generate: boolean): Encoding =>
    formatAndType(args, at, generate);

  /** GetPrivateKeyEncodingFromJs: format, type, then (outside input) a cipher, then a passphrase. */
  const privateEncoding = (
    args: readonly unknown[],
    at: number,
    input: boolean,
    generate = false
  ): Encoding & { readonly next: number } => {
    const base = formatAndType(args, at, generate);
    let next = at + 2;
    if (base.keyObject) return { ...base, next: next + (input ? 0 : 1) + 1 };
    if (base.format === KEY_FORMAT.rawPrivate || base.format === KEY_FORMAT.rawSeed)
      return { ...base, next: next + (input ? 0 : 1) + 1 };
    let cipher: string | undefined;
    if (!input) {
      const value = args[next];
      if (typeof value === "string") cipher = value;
      next += 1;
    }
    const pass = args[next];
    const passphrase = deps.isBufferSource(pass) ? deps.bufferBytes(pass).slice() : undefined;
    if (passphrase !== undefined && passphrase.byteLength > 0x7fffffff)
      throw nodeError("ERR_OUT_OF_RANGE", "passphrase is too big");
    return { ...base, cipher, passphrase, next: next + 1 };
  };

  const passArgs = (a: Allocator, passphrase: Uint8Array | undefined): [number, number] =>
    passphrase === undefined ? [0, -1] : [a.bytes(passphrase), passphrase.byteLength];

  /** The five slots a key argument takes: data, format, type, passphrase, namedCurve. */
  const KEY_SLOTS = 5;

  /** GetPrivateKeyFromJs: an OpenSSL STORE URI, a JWK, raw bytes, PEM or DER bytes, or a KeyObjectHandle; five slots from `at`. */
  const parsePrivate = (
    args: readonly unknown[],
    at: number,
    allowKeyObject: boolean
  ): KeyArg & { readonly next: number } => {
    const data = args[at];
    const format = args[at + 1];
    const next = at + KEY_SLOTS;
    if (typeof data === "object" && data !== null && !deps.isBufferSource(data) && !(data instanceof KeyObjectHandle)) {
      if (format === KEY_FORMAT.store)
        return {
          key: loadFromStore(data as Record<string, unknown>, args[at + 3]),
          owned: true,
          handle: undefined,
          next
        };
      if (format === KEY_FORMAT.jwk)
        return { key: importJwk(data as Record<string, unknown>), owned: true, handle: undefined, next };
    }
    if (typeof data === "string" || deps.isBufferSource(data)) {
      if (format === KEY_FORMAT.rawPrivate || format === KEY_FORMAT.rawSeed)
        return { key: importRawKey(args, at), owned: true, handle: undefined, next };
      const bytes = stringOrBuffer(data);
      const encoding = privateEncoding(args, at + 1, true);
      const key = openssl.scoped((a) =>
        openssl.call(
          "oc_key_parse_private",
          a.bytes(bytes),
          bytes.byteLength,
          encoding.format,
          encoding.type,
          ...passArgs(a, encoding.passphrase)
        )
      );
      ok(key);
      return { key, owned: true, handle: undefined, next };
    }
    const handle = handleOf(data);
    check(handle !== undefined && allowKeyObject && handle.keyType === KEY_TYPE.private, "a private KeyObjectHandle");
    return { key: handle.key, owned: false, handle, next };
  };

  /** GetPublicOrPrivateKeyFromJs: five slots from `at`; a STORE URI only when `allowStore`. */
  const parsePublicOrPrivate = (
    args: readonly unknown[],
    at: number,
    allowStore = false
  ): KeyArg & { readonly next: number } => {
    const data = args[at];
    const format = args[at + 1];
    const next = at + KEY_SLOTS;
    if (typeof data === "object" && data !== null && !deps.isBufferSource(data) && !(data instanceof KeyObjectHandle)) {
      if (format === KEY_FORMAT.jwk)
        return { key: importJwk(data as Record<string, unknown>), owned: true, handle: undefined, next };
      if (format === KEY_FORMAT.store) {
        if (allowStore) return parsePrivate(args, at, false);
        throw nodeError("ERR_INVALID_ARG_VALUE", "URLs for OpenSSL STORE loaders are only accepted for private keys");
      }
    }
    if (typeof data === "string" || deps.isBufferSource(data)) {
      if (format === KEY_FORMAT.rawPublic || format === KEY_FORMAT.rawPrivate || format === KEY_FORMAT.rawSeed) {
        return { key: importRawKey(args, at), owned: true, handle: undefined, next };
      }
      const bytes = stringOrBuffer(data);
      if (bytes.byteLength > 0x7fffffff) throw nodeError("ERR_OUT_OF_RANGE", "keyData is too big");
      const encoding = privateEncoding(args, at + 1, true);
      const key = openssl.scoped((a) =>
        openssl.call(
          "oc_key_parse_public_or_private",
          a.bytes(bytes),
          bytes.byteLength,
          encoding.format,
          encoding.type,
          ...passArgs(a, encoding.passphrase)
        )
      );
      ok(key);
      return { key, owned: true, handle: undefined, next };
    }
    const handle = handleOf(data);
    check(handle !== undefined && handle.keyType !== KEY_TYPE.secret, "an asymmetric KeyObjectHandle");
    return { key: handle.key, owned: false, handle, next };
  };

  /** ValidateRawKeyImportFormat. */
  const validateRawFormat = (name: string, entry: KeyAlgorithm | undefined, format: number): KeyAlgorithm => {
    if (entry === undefined) throw nodeError("ERR_INVALID_ARG_VALUE", `Invalid asymmetricKeyType: ${name}`);
    const privateFormat = seedSize(entry) !== 0 ? KEY_FORMAT.rawSeed : KEY_FORMAT.rawPrivate;
    const supportsRaw = entry.name === "EC" || isOkp(entry) || isPqc(entry);
    if (supportsRaw && (format === KEY_FORMAT.rawPublic || format === privateFormat)) return entry;
    throw nodeError("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
  };

  /**
   * ImportRawKeyFromArgs and ImportRawKey: slots (bytes, format, asymmetricKeyType, passphrase,
   * namedCurve) from `at`; the key is public for kKeyFormatRawPublic, private otherwise.
   */
  const importRawKey = (args: readonly unknown[], at: number): number => {
    const bytes = deps.bufferBytes(args[at]);
    if (bytes.byteLength > 0x7fffffff) throw nodeError("ERR_OUT_OF_RANGE", "keyData is too big");
    const format = Number(args[at + 1]);
    const isPublic = format === KEY_FORMAT.rawPublic;
    check(typeof args[at + 2] === "string", "asymmetricKeyType must be a string");
    const name = args[at + 2] as string;
    let entry = keyAlgorithmFromName(name);
    // Raw key types require their exact public spelling.
    if (entry !== undefined && (entry.keyTypeName === undefined || entry.keyTypeName !== name)) entry = undefined;
    entry = validateRawFormat(name, entry, format);
    const invalid = (): never => {
      openssl.call("oc_error_clear");
      throw nodeError("ERR_INVALID_ARG_VALUE", "Invalid key data");
    };
    let key: number;
    if (entry.name === "EC") {
      const curve = typeof args[at + 4] === "string" ? (args[at + 4] as string) : "";
      if (openssl.scoped((a) => openssl.call("oc_curve_id", a.string(curve))) === 0)
        throw nodeError("ERR_CRYPTO_INVALID_CURVE");
      key = openssl.scoped((a) =>
        openssl.call(
          isPublic ? "oc_key_init_ec_raw" : "oc_key_init_ec_private_raw",
          a.string(curve),
          a.bytes(bytes),
          bytes.byteLength
        )
      );
    } else if (isOkp(entry)) {
      key = openssl.scoped((a) =>
        openssl.call(
          "oc_key_init_ed_raw",
          entry.id,
          a.bytes(bytes),
          bytes.byteLength,
          isPublic ? KEY_TYPE.public : KEY_TYPE.private
        )
      );
    } else {
      key = openssl.scoped((a) =>
        openssl.call(
          "oc_key_init_pqc_raw",
          a.string(entry.name),
          a.bytes(bytes),
          bytes.byteLength,
          isPublic ? KEY_TYPE.public : KEY_TYPE.private
        )
      );
    }
    if (key === 0) invalid();
    return key;
  };

  /** A raw key's public bytes, or undefined. */
  const rawPublicOf = (key: number): Uint8Array | undefined => {
    if (openssl.call("oc_key_raw", key, 0) === 0) {
      openssl.call("oc_error_clear");
      return pqcPublicFromSpki(key);
    }
    return take();
  };
  const sameBytes = (a: Uint8Array | undefined, b: Uint8Array): boolean =>
    a !== undefined && a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);

  /** ImportJWKRawKey: an OKP (crv, x, d) or AKP (alg, pub, priv) JWK, through EVPKeyPointer::NewRawJwk. */
  const importJwkRaw = (jwk: Record<string, unknown>, akp: boolean): number => {
    const [nameValue, publicValue, privateValue] = akp
      ? [jwk["alg"], jwk["pub"], jwk["priv"]]
      : [jwk["crv"], jwk["x"], jwk["d"]];
    const invalidKey = akp ? "Invalid JWK AKP key" : "Invalid JWK OKP key";
    const validMaterial =
      typeof publicValue === "string" && (privateValue === undefined || typeof privateValue === "string");
    if (!akp && (typeof nameValue !== "string" || !validMaterial))
      throw nodeError("ERR_CRYPTO_INVALID_JWK", invalidKey);
    const name = typeof nameValue === "string" ? nameValue : "";
    const entry = keyAlgorithmFromName(name);
    if (entry === undefined || (akp ? !isPqc(entry) : !isOkp(entry)) || entry.name !== name) {
      throw nodeError("ERR_CRYPTO_INVALID_JWK", akp ? 'Unsupported JWK AKP "alg"' : invalidKey);
    }
    if (!validMaterial) throw nodeError("ERR_CRYPTO_INVALID_JWK", invalidKey);
    const publicBytes = decodeBase64(publicValue as string);
    const isPrivate = typeof privateValue === "string";
    const material = isPrivate ? decodeBase64(privateValue) : publicBytes;
    const type = isPrivate ? KEY_TYPE.private : KEY_TYPE.public;
    const key = isOkp(entry)
      ? openssl.scoped((a) =>
          openssl.call("oc_key_init_ed_raw", entry.id, a.bytes(material), material.byteLength, type)
        )
      : openssl.scoped((a) =>
          openssl.call("oc_key_init_pqc_raw", a.string(entry.name), a.bytes(material), material.byteLength, type)
        );
    if (key === 0) {
      openssl.call("oc_error_clear");
      throw nodeError("ERR_CRYPTO_INVALID_JWK", invalidKey);
    }
    if (isPrivate && !sameBytes(rawPublicOf(key), publicBytes)) {
      openssl.call("oc_key_free", key);
      throw nodeError("ERR_CRYPTO_INVALID_JWK", invalidKey);
    }
    return key;
  };

  /** ImportJWKRsaKey. */
  const importJwkRsa = (jwk: Record<string, unknown>): number => {
    const invalid = (): never => {
      throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK RSA key");
    };
    const names = ["n", "e", "d", "p", "q", "dp", "dq", "qi"] as const;
    const [n, e, d] = [jwk["n"], jwk["e"], jwk["d"]];
    const oth = jwk["oth"];
    if (typeof n !== "string" || typeof e !== "string") invalid();
    if (d !== undefined && typeof d !== "string") invalid();
    const isPrivate = typeof d === "string";
    if (!isPrivate && oth !== undefined) invalid();
    if (isPrivate && names.slice(3).some((name) => typeof jwk[name] !== "string")) invalid();
    // A multi-prime ("oth") key needs EVPKeyPointer::NewRSA with other primes, which native/openssl.cc does not take.
    if (isPrivate && oth !== undefined) invalid();
    const values = (isPrivate ? names : names.slice(0, 2)).map((name) => decodeBase64(String(jwk[name])));
    const key = openssl.scoped((a) => {
      // Every allocation first: one can grow wasm memory and detach an earlier view of it.
      const parts = a.ints(16);
      const pointers = values.map((bytes) => a.bytes(bytes));
      const view = new DataView(openssl.native.exports.memory.buffer);
      values.forEach((bytes, i) => {
        view.setInt32(parts + i * 8, pointers[i] ?? 0, true);
        view.setInt32(parts + i * 8 + 4, bytes.byteLength, true);
      });
      return openssl.call("oc_key_from_jwk_rsa", parts, isPrivate ? 1 : 0);
    });
    ok(key);
    return key;
  };

  /** ImportJWKEcKey: the curve is the JWK's crv; a private key's d must give its (x, y). */
  const importJwkEc = (jwk: Record<string, unknown>): number => {
    const crv = jwk["crv"];
    if (typeof crv !== "string") throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK EC key");
    if (openssl.scoped((a) => openssl.call("oc_curve_id", a.string(crv))) === 0)
      throw nodeError("ERR_CRYPTO_INVALID_CURVE");
    const [x, y, d] = [jwk["x"], jwk["y"], jwk["d"]];
    if (typeof x !== "string" || typeof y !== "string" || (d !== undefined && typeof d !== "string"))
      throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK EC key");
    const [xb, yb] = [decodeBase64(x), decodeBase64(y)];
    const db = typeof d === "string" ? decodeBase64(d) : undefined;
    const key = openssl.scoped((a) =>
      openssl.call(
        "oc_key_from_jwk_ec",
        a.string(crv),
        a.bytes(xb),
        xb.byteLength,
        a.bytes(yb),
        yb.byteLength,
        db === undefined ? 0 : a.bytes(db),
        db === undefined ? -1 : db.byteLength
      )
    );
    ok(key);
    if (db !== undefined) {
      // ECKeyPointer::checkPrivateKey: d*G == (x, y).
      const fromJwk = openssl.call("oc_key_ec_raw", key, 0, 4) === 0 ? undefined : take();
      let matches = false;
      if (fromJwk !== undefined) {
        const coordinate = (fromJwk.byteLength - 1) / 2;
        const scalar =
          db.byteLength >= coordinate ? db : Uint8Array.from([...new Uint8Array(coordinate - db.byteLength), ...db]);
        const derived = openssl.scoped((a) =>
          openssl.call("oc_key_init_ec_private_raw", a.string(crv), a.bytes(scalar), scalar.byteLength)
        );
        if (derived !== 0) {
          matches = openssl.call("oc_key_ec_raw", derived, 0, 4) !== 0 && sameBytes(take(), fromJwk);
          openssl.call("oc_key_free", derived);
        } else {
          // An order longer than the coordinates (or a scalar of another length): trust OpenSSL's own setPrivateKey check.
          matches = true;
        }
      }
      openssl.call("oc_error_clear");
      if (!matches) {
        openssl.call("oc_key_free", key);
        throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK EC key");
      }
    }
    return key;
  };

  /** ImportJWKFromArgs: by kty. */
  const importJwk = (jwk: Record<string, unknown>): number => {
    const kty = jwk["kty"];
    if (typeof kty !== "string") throw nodeError("ERR_CRYPTO_INVALID_JWK");
    if (kty === "RSA") return importJwkRsa(jwk);
    if (kty === "EC") return importJwkEc(jwk);
    if (kty === "OKP") return importJwkRaw(jwk, false);
    if (kty === "AKP") return importJwkRaw(jwk, true);
    throw nodeError("ERR_CRYPTO_INVALID_JWK", `${kty} is not a supported JWK key type`);
  };

  /**
   * EVPKeyPointer::TryLoadPrivateKeyFromStore for the file loader, the one OpenSSL has built in: the
   * file (through the kernel; wasm OpenSSL cannot open it) holds a PEM or DER private key.
   */
  const loadFromStore = (store: Record<string, unknown>, pass: unknown): number => {
    const uri = store["uri"];
    check(typeof uri === "string", "a STORE descriptor has a uri");
    const passphrase = deps.isBufferSource(pass) ? deps.bufferBytes(pass).slice() : undefined;
    if (passphrase !== undefined && passphrase.byteLength > 0x7fffffff)
      throw nodeError("ERR_OUT_OF_RANGE", "passphrase is too big");
    const failed = (): never => {
      throw nodeError("ERR_CRYPTO_OPERATION_FAILED", "Failed to load private key through an OpenSSL STORE loader");
    };
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(uri)?.[1]?.toLowerCase();
    if (scheme !== undefined && scheme !== "file") failed();
    const path = scheme === "file" ? decodeURIComponent(uri.replace(/^file:(\/\/[^/]*)?/i, "")) : uri;
    let bytes: Uint8Array;
    try {
      bytes = (requireBuiltin(rt, "fs") as { readFileSync: (path: string) => Uint8Array }).readFileSync(path);
    } catch {
      return failed();
    }
    const attempts: [number, number][] = [
      [KEY_FORMAT.pem, 1],
      [KEY_FORMAT.der, 1],
      [KEY_FORMAT.der, 3],
      [KEY_FORMAT.der, 0]
    ];
    for (const [format, type] of attempts) {
      const key = openssl.scoped((a) =>
        openssl.call("oc_key_parse_private", a.bytes(bytes), bytes.byteLength, format, type, ...passArgs(a, passphrase))
      );
      if (key !== 0) return key;
      const error = openssl.takeError();
      if (error !== undefined && (error as { code?: unknown }).code === "ERR_MISSING_PASSPHRASE")
        throw nodeError("ERR_MISSING_PASSPHRASE", "Passphrase required for encrypted key");
    }
    throw nodeError("ERR_CRYPTO_OPERATION_FAILED", "No private key found through the OpenSSL STORE loader");
  };

  /** Runs `body` with a key argument and frees it after if the call parsed it. */
  const withKey = <T>(arg: KeyArg, body: (key: number) => T): T => {
    try {
      return body(arg.key);
    } finally {
      if (arg.owned) openssl.call("oc_key_free", arg.key);
    }
  };

  const encodeKeyBytes = (bytes: Uint8Array, format: number): unknown =>
    format === KEY_FORMAT.pem ? new TextDecoder().decode(bytes) : deps.toBuffer(bytes);

  /** ToEncodedPublicKey. */
  const encodePublic = (handle: KeyObjectHandle, encoding: Encoding): unknown => {
    if (encoding.keyObject) return handle.withType(KEY_TYPE.public);
    if (encoding.format === KEY_FORMAT.jwk) return handle.withType(KEY_TYPE.public).exportJwk({}, false);
    ok(openssl.call("oc_key_export_public", handle.key, encoding.format, encoding.type, encoding.ecPointForm));
    const bytes = take();
    return encoding.format === KEY_FORMAT.rawPublic ? deps.toBuffer(bytes) : encodeKeyBytes(bytes, encoding.format);
  };

  /** ToEncodedPrivateKey. */
  const encodePrivate = (handle: KeyObjectHandle, encoding: Encoding): unknown => {
    if (encoding.keyObject) return handle.withType(KEY_TYPE.private);
    if (encoding.format === KEY_FORMAT.jwk) return handle.exportJwk({}, false);
    ok(
      openssl.scoped((a) =>
        openssl.call(
          "oc_key_export_private",
          handle.key,
          encoding.format,
          encoding.type,
          encoding.cipher === undefined ? 0 : a.string(encoding.cipher),
          ...passArgs(a, encoding.passphrase)
        )
      )
    );
    const bytes = take();
    return encoding.format === KEY_FORMAT.rawPrivate || encoding.format === KEY_FORMAT.rawSeed
      ? deps.toBuffer(bytes)
      : encodeKeyBytes(bytes, encoding.format);
  };

  /** A key pair job's encodings: public format and type, then private format, type, cipher, passphrase. */
  const pairEncodings = (
    args: readonly unknown[],
    at: number
  ): { publicEncoding: Encoding; privateEncoding: Encoding } => {
    const pub = publicEncoding(args, at, true);
    const priv = privateEncoding(args, at + 2, false, true);
    if (
      !priv.keyObject &&
      priv.cipher !== undefined &&
      openssl.scoped((a) => openssl.call("oc_cipher_info", a.string(priv.cipher ?? ""), 0, 0, 0, 0, 0, a.ints(5))) === 0
    ) {
      throw nodeError("ERR_CRYPTO_UNKNOWN_CIPHER");
    }
    openssl.call("oc_out_release");
    return { publicEncoding: pub, privateEncoding: priv };
  };

  /** KeyPairGenTraits::AdditionalConfig's tail: in WebCrypto mode, no encodings. */
  type PairConfig = {
    readonly encodings: ReturnType<typeof pairEncodings> | undefined;
    readonly webCrypto: WebCryptoKeyGenConfig | undefined;
  };
  /** WebCryptoKeyGenConfig: the algorithm dictionary, usage masks, and extractable flag of a WebCrypto key generation. */
  type WebCryptoKeyGenConfig = {
    readonly algorithm: object;
    readonly publicUsages: number;
    readonly privateUsages: number;
    readonly extractable: boolean;
  };

  /** KeyGenJob::New's tail after AdditionalConfig: the encodings, or (kCryptoJobWebCrypto) the CryptoKey parameters. */
  const pairConfig = (mode: number, args: readonly unknown[], at: number): PairConfig => {
    if (mode !== JOB.webCrypto) return { encodings: pairEncodings(args, at), webCrypto: undefined };
    const [algorithm, publicUsages, privateUsages, extractable] = [args[at], args[at + 1], args[at + 2], args[at + 3]];
    check(
      typeof algorithm === "object" &&
        algorithm !== null &&
        typeof publicUsages === "number" &&
        typeof privateUsages === "number" &&
        typeof extractable === "boolean",
      "WebCrypto key pair arguments"
    );
    return { encodings: undefined, webCrypto: { algorithm, publicUsages, privateUsages, extractable } };
  };

  /** KeyGenJob<KeyPairGenTraits>: generation is the work; encoding errors are thrown from a sync run(). */
  const keyPairJob = (job: { ondone: unknown }, mode: number, generate: () => number, config: PairConfig): unknown =>
    runJob(rt, job, mode, () => {
      const key = generate();
      if (key === 0) {
        openssl.call("oc_job_failed", 1);
        openssl.fail();
      }
      const handle = KeyObjectHandle.fromKey(key);
      const { webCrypto, encodings } = config;
      if (webCrypto !== undefined) {
        // EncodeWebCryptoKey: { publicKey, privateKey }, CryptoKeys over the one key; the public one extractable.
        const result = {};
        Object.defineProperty(result, "publicKey", {
          value: newCryptoKey(handle.withType(KEY_TYPE.public), webCrypto.algorithm, webCrypto.publicUsages, true),
          writable: true,
          enumerable: true,
          configurable: true
        });
        Object.defineProperty(result, "privateKey", {
          value: newCryptoKey(
            handle.withType(KEY_TYPE.private),
            webCrypto.algorithm,
            webCrypto.privateUsages,
            webCrypto.extractable
          ),
          writable: true,
          enumerable: true,
          configurable: true
        });
        return result;
      }
      check(encodings !== undefined, "key pair encodings");
      try {
        return [encodePublic(handle, encodings.publicEncoding), encodePrivate(handle, encodings.privateEncoding)];
      } catch (error) {
        throw new ThrowFromRun(error);
      }
    });

  const digestByName = (name: unknown, label: string): number => {
    const md = openssl.scoped((a) => openssl.call("oc_digest_by_name", a.string(String(name))));
    if (md === 0) throw nodeError("ERR_CRYPTO_INVALID_DIGEST", `Invalid ${label}: ${String(name)}`);
    return md;
  };

  class RsaKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: unknown, ...args: unknown[]) {
      const jobMode = checkMode(mode);
      const [variant, bits, exponent] = args;
      check(
        typeof variant === "number" && typeof bits === "number" && typeof exponent === "number",
        "RsaKeyPairGenJob arguments"
      );
      const pss = variant === 1;
      let md = 0;
      let mgf1 = 0;
      let saltlen = -1;
      let at = 3;
      if (pss) {
        if (args[3] !== undefined) md = digestByName(args[3], "digest");
        if (args[4] !== undefined) mgf1 = digestByName(args[4], "MGF1 digest");
        if (args[5] !== undefined) {
          saltlen = Number(args[5]);
          if (saltlen < 0) throw nodeError("ERR_OUT_OF_RANGE", "salt length is out of range");
        }
        at = 6;
      }
      const config = pairConfig(jobMode, args, at);
      this.#run = () =>
        keyPairJob(
          this,
          jobMode,
          () => openssl.call("oc_keygen_rsa", pss ? 1 : 0, bits, exponent >>> 0, md, mgf1, saltlen),
          config
        );
    }
    run(): unknown {
      return this.#run();
    }
  }

  class EcKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: unknown, ...args: unknown[]) {
      const jobMode = checkMode(mode);
      const [curve, encoding] = args;
      check(typeof curve === "string", "EcKeyPairGenJob curve");
      const nid = openssl.scoped((a) => openssl.call("oc_curve_id", a.string(curve)));
      if (nid === 0) throw nodeError("ERR_CRYPTO_INVALID_CURVE");
      // A missing param_encoding is OPENSSL_EC_NAMED_CURVE.
      const paramEncoding = encoding === undefined || encoding === null ? 1 : encoding;
      check(typeof paramEncoding === "number", "EcKeyPairGenJob param_encoding");
      if (paramEncoding !== 0 && paramEncoding !== 1)
        throw nodeError("ERR_OUT_OF_RANGE", "Invalid param_encoding specified");
      const config = pairConfig(jobMode, args, 2);
      this.#run = () => keyPairJob(this, jobMode, () => openssl.call("oc_keygen_ec", nid, paramEncoding), config);
    }
    run(): unknown {
      return this.#run();
    }
  }

  /**
   * NamedKeyPairGenTraits: an OKP or post-quantum key by KeyAlgorithm name. Outside WebCrypto the
   * name must be the lowercase key type name; WebCrypto passes the normalized algorithm name.
   */
  class NamedKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: unknown, ...args: unknown[]) {
      const jobMode = checkMode(mode);
      const [name] = args;
      check(typeof name === "string", "NamedKeyPairGenJob name");
      const entry = keyAlgorithmFromName(name);
      if (
        entry === undefined ||
        (!isOkp(entry) && !isPqc(entry)) ||
        (jobMode !== JOB.webCrypto && name !== entry.keyTypeName)
      ) {
        throw nodeError(
          "ERR_INVALID_ARG_VALUE",
          `The argument 'type' must be a supported key type. Received '${name}'`
        );
      }
      const config = pairConfig(jobMode, args, 1);
      this.#run = () => keyPairJob(this, jobMode, () => openssl.call("oc_keygen_nid", entry.id), config);
    }
    run(): unknown {
      return this.#run();
    }
  }

  class DsaKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: unknown, ...args: unknown[]) {
      const jobMode = checkMode(mode);
      const [bits, divisor] = args;
      check(typeof bits === "number" && typeof divisor === "number" && divisor >= -1, "DsaKeyPairGenJob arguments");
      const config = pairConfig(jobMode, args, 2);
      this.#run = () => keyPairJob(this, jobMode, () => openssl.call("oc_keygen_dsa", bits, divisor), config);
    }
    run(): unknown {
      return this.#run();
    }
  }

  class DhKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: unknown, ...args: unknown[]) {
      const jobMode = checkMode(mode);
      let generate: () => number;
      let at: number;
      const first = args[0];
      if (typeof first === "string") {
        if (openssl.scoped((a) => openssl.call("oc_dh_group_exists", a.string(first))) === 0)
          throw nodeError("ERR_CRYPTO_UNKNOWN_DH_GROUP");
        generate = () => openssl.scoped((a) => openssl.call("oc_keygen_dh", a.string(first), 0, -1, 0, 2));
        at = 1;
      } else {
        const generator = args[1];
        check(typeof generator === "number", "DhKeyPairGenJob generator");
        if (typeof first === "number") {
          if (first < 0) throw nodeError("ERR_OUT_OF_RANGE", "Invalid prime size");
          generate = () => openssl.call("oc_keygen_dh", 0, 0, -1, first, generator);
        } else {
          const prime = deps.bufferBytes(first).slice();
          if (prime.byteLength > 0x7fffffff) throw nodeError("ERR_OUT_OF_RANGE", "prime is too big");
          generate = () =>
            openssl.scoped((a) => openssl.call("oc_keygen_dh", 0, a.bytes(prime), prime.byteLength, 0, generator));
        }
        at = 2;
      }
      const config = pairConfig(jobMode, args, at);
      this.#run = () => keyPairJob(this, jobMode, generate, config);
    }
    run(): unknown {
      return this.#run();
    }
  }

  /**
   * SecretKeyGenTraits: `bits` / 8 random bytes; in WebCrypto mode NumBitsToBytes(bits) truncated to
   * the bit length, made into a CryptoKey with (algorithm, usagesMask, extractable).
   */
  class SecretKeyGenJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #bits: number;
    readonly #webCrypto:
      | { readonly algorithm: object; readonly usages: number; readonly extractable: boolean }
      | undefined;
    constructor(mode: unknown, bits: unknown, algorithm?: unknown, usages?: unknown, extractable?: unknown) {
      this.#mode = checkMode(mode);
      check(typeof bits === "number" && bits >= 0 && Number.isInteger(bits), "SecretKeyGenJob bits");
      this.#bits = bits;
      if (this.#mode === JOB.webCrypto) {
        check(
          typeof algorithm === "object" &&
            algorithm !== null &&
            typeof usages === "number" &&
            typeof extractable === "boolean",
          "WebCrypto secret key arguments"
        );
        this.#webCrypto = { algorithm, usages, extractable };
      }
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, () => {
        const webCrypto = this.#webCrypto;
        const bytes = new Uint8Array(webCrypto === undefined ? Math.floor(this.#bits / 8) : Math.ceil(this.#bits / 8));
        deps.fillRandom(bytes);
        const remainder = this.#bits % 8;
        if (webCrypto !== undefined && remainder !== 0)
          bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) & ((0xff << (8 - remainder)) & 0xff);
        const handle = KeyObjectHandle.fromSecret(bytes);
        return webCrypto === undefined
          ? handle
          : newCryptoKey(handle, webCrypto.algorithm, webCrypto.usages, webCrypto.extractable);
      });
    }
  }

  const checkMode = (mode: unknown): number => jobMode(mode);

  // NativeKeyObject and NativeCryptoKey: the native base classes of KeyObject and CryptoKey. Their
  // internal fields are kept here, keyed by the instance.
  /** The handles NativeKeyObjects wrap: a KeyObject is its NativeKeyObject, which C++ unwraps to the handle's data. */
  type CryptoKeyFields = {
    readonly handle: KeyObjectHandle;
    algorithm: object | undefined;
    usagesMask: number;
    extractable: boolean;
    readonly secondary: KeyObjectHandle | undefined;
    readonly seed: Uint8Array | undefined;
  };
  const cryptoKeys = new WeakMap<object, CryptoKeyFields>();
  let internalCryptoKey: (new (...args: unknown[]) => object) | undefined;
  let keyObjectConstructors: readonly unknown[] | undefined;

  /** NativeCryptoKey::Create: new InternalCryptoKey(handle, algorithm, usagesMask, extractable), loading internal/crypto/keys first if need be. */
  const newCryptoKey = (
    handle: KeyObjectHandle,
    algorithm: object,
    usagesMask: number,
    extractable: boolean
  ): object => {
    if (internalCryptoKey === undefined) requireBuiltin(rt, "internal/crypto/keys");
    check(internalCryptoKey !== undefined, "createCryptoKeyClass has not run");
    return new internalCryptoKey(handle, algorithm, usagesMask >>> 0, extractable);
  };

  const invalidThis = (type: string): Error =>
    codedError(TypeError, "ERR_INVALID_THIS", `Value of "this" must be of type ${type}`);

  return {
    KeyObjectHandle,
    handleOf,
    parsePrivate,
    parsePublicOrPrivate,
    withKey,
    members: {
      KeyObjectHandle,
      RsaKeyPairGenJob,
      EcKeyPairGenJob,
      NamedKeyPairGenJob,
      DsaKeyPairGenJob,
      DhKeyPairGenJob,
      SecretKeyGenJob,
      getCurves(): string[] {
        openssl.call("oc_get_curves");
        return new TextDecoder()
          .decode(take())
          .split("\0")
          .filter((name) => name !== "");
      },
      /** IsKeyAlgorithmAvailable: KeyAlgorithm::FromName(name)->isAvailable(). */
      isKeyAlgorithmAvailable(name: unknown): boolean {
        check(typeof name === "string", "isKeyAlgorithmAvailable takes a string");
        return keyAlgorithmFromName(name) !== undefined;
      },
      createNativeKeyObjectClass(callback: unknown): unknown {
        check(typeof callback === "function", "callback must be a function");
        class NativeKeyObject {
          constructor(handle: unknown) {
            check(handle instanceof KeyObjectHandle, "NativeKeyObject takes a KeyObjectHandle");
            nativeHandles.set(this, handle);
          }
        }
        const result: unknown = Reflect.apply(callback, undefined, [NativeKeyObject]);
        // The secret, public, and private KeyObject constructors, which C++ keeps for deserialization.
        if (Array.isArray(result)) keyObjectConstructors = result.slice(1, 4);
        return result;
      },
      /** NativeKeyObject::GetSlots: [type, handle]. */
      getKeyObjectSlots(key: unknown): unknown[] {
        const handle = typeof key === "object" && key !== null ? nativeHandles.get(key) : undefined;
        if (handle === undefined) throw invalidThis("KeyObject");
        return [handle.keyType, handle];
      },
      isKeyObject: (value: unknown): boolean => typeof value === "object" && value !== null && nativeHandles.has(value),
      createCryptoKeyClass(callback: unknown): unknown {
        check(typeof callback === "function", "callback must be a function");
        /** NativeCryptoKey::New: (handle, algorithm, usagesMask, extractable[, secondaryHandle[, seedData]]). */
        class NativeCryptoKey {
          constructor(...args: unknown[]) {
            check(args.length >= 4 && args.length <= 6, "NativeCryptoKey takes four to six arguments");
            const [handle, algorithm, usagesMask, extractable, secondary, seed] = args;
            check(handle instanceof KeyObjectHandle, "NativeCryptoKey takes a KeyObjectHandle");
            check(secondary === undefined || secondary instanceof KeyObjectHandle, "a secondary KeyObjectHandle");
            check(seed === undefined || deps.isBufferSource(seed), "seed data");
            const fields: CryptoKeyFields = {
              handle,
              algorithm: undefined,
              usagesMask: 0,
              extractable: false,
              secondary: secondary as KeyObjectHandle | undefined,
              seed: seed === undefined ? undefined : deps.bufferBytes(seed).slice()
            };
            if (algorithm !== undefined) {
              check(
                typeof algorithm === "object" &&
                  algorithm !== null &&
                  typeof usagesMask === "number" &&
                  typeof extractable === "boolean",
                "CryptoKey slots"
              );
              fields.algorithm = algorithm;
              fields.usagesMask = usagesMask >>> 0;
              fields.extractable = extractable;
            }
            cryptoKeys.set(this, fields);
          }
        }
        const result: unknown = Reflect.apply(callback, undefined, [NativeCryptoKey]);
        check(
          Array.isArray(result) && typeof result[1] === "function" && internalCryptoKey === undefined,
          "createCryptoKeyClass's callback result"
        );
        internalCryptoKey = result[1] as new (...args: unknown[]) => object;
        return result;
      },
      /** NativeCryptoKey::GetSlots: [type, extractable, algorithm, usagesMask, handle, secondaryHandle, seedData]. */
      getCryptoKeySlots(key: unknown): unknown[] {
        const fields = typeof key === "object" && key !== null ? cryptoKeys.get(key) : undefined;
        if (fields === undefined) throw invalidThis("CryptoKey");
        check(typeof fields.algorithm === "object", "a CryptoKey's algorithm");
        return [
          fields.handle.keyType,
          fields.extractable,
          fields.algorithm,
          fields.usagesMask,
          fields.handle,
          fields.secondary,
          fields.seed === undefined ? undefined : deps.toBuffer(fields.seed.slice())
        ];
      },
      isCryptoKey: (value: unknown): boolean => typeof value === "object" && value !== null && cryptoKeys.has(value)
    },
    /** NativeCryptoKey::Create, for jobs that resolve with CryptoKeys. */
    newCryptoKey,
    /** The KeyObject subclasses for a deserialized key, by key type. */
    keyObjectConstructor: (type: number): unknown => keyObjectConstructors?.[type]
  };
}

export { JOB };
