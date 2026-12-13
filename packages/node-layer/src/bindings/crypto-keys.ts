// internalBinding('crypto'), key objects: KeyObjectHandle, createNativeKeyObjectClass, and the key
// pair generation jobs, as src/crypto/crypto_{keys,keygen,rsa,ec,dh,dsa,ml_dsa}.cc expose them. Secret
// keys are their bytes here; public and private keys are OpenSSL EVP_PKEYs in node-native.wasm
// (native/openssl.cc's KeyData), freed when their handle is collected. Post-quantum keys (ML-DSA,
// ML-KEM, SLH-DSA) are native/pqc.cc's, which also owns their ids.
import type { Runtime } from "../runtime.ts";
import { JOB, runJob, ThrowFromRun } from "./crypto-job.ts";
import { nodeError } from "./openssl.ts";
import type { Allocator, OpenSSL } from "./openssl.ts";

export const KEY_TYPE = { secret: 0, public: 1, private: 2 } as const;
const KEY_FORMAT = { der: 0, pem: 1, jwk: 2, rawPublic: 3, rawPrivate: 4, rawSeed: 5 } as const;
const EVP_PKEY = { RSA: 6, RSA2: 19, RSA_PSS: 912, DSA: 116, DH: 28, EC: 408, ED25519: 1087, ED448: 1088, X25519: 1034, X448: 1035 } as const;

/** GetAsymmetricKeyType's names; post-quantum ones come from native/pqc.cc. */
const KEY_TYPE_NAMES: ReadonlyMap<number, string> = new Map([
  [EVP_PKEY.RSA, "rsa"], [EVP_PKEY.RSA_PSS, "rsa-pss"], [EVP_PKEY.DSA, "dsa"], [EVP_PKEY.DH, "dh"], [EVP_PKEY.EC, "ec"],
  [EVP_PKEY.ED25519, "ed25519"], [EVP_PKEY.ED448, "ed448"], [EVP_PKEY.X25519, "x25519"], [EVP_PKEY.X448, "x448"]
]);

/** GetNidFromName for InitEDRaw. */
const RAW_KEY_IDS: ReadonlyMap<string, number> = new Map([
  ["ed25519", EVP_PKEY.ED25519], ["ed448", EVP_PKEY.ED448], ["x25519", EVP_PKEY.X25519], ["x448", EVP_PKEY.X448]
]);

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}

const HEX = /^[0-9a-f]*$/;
const hexBytes = (hex: string): Uint8Array => {
  check(HEX.test(hex) && hex.length % 2 === 0, "hex");
  return Uint8Array.from({ length: hex.length / 2 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
};

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES: ReadonlyMap<string, number> = new Map([...[...BASE64_ALPHABET].map((char, i) => [char, i] as const), ["-", 62], ["_", 63]]);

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
export type KeyArg = { readonly key: number; readonly owned: boolean; readonly handle: KeyObjectHandleLike | undefined };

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
  const stringOrBuffer = (value: unknown): Uint8Array => (typeof value === "string" ? new TextEncoder().encode(value) : deps.bufferBytes(value));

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

    init(type: unknown, ...args: unknown[]): void {
      check(type === KEY_TYPE.secret || type === KEY_TYPE.public || type === KEY_TYPE.private, "init key type");
      if (type === KEY_TYPE.secret) {
        this.#secret = deps.bufferBytes(args[0]).slice();
        this.#type = KEY_TYPE.secret;
        return;
      }
      if (type === KEY_TYPE.private) {
        this.#adopt(parsePrivate(args, 0, false).key);
        return;
      }
      // addRefWithType(kKeyTypePublic): a private key given here becomes its public half.
      const parsed = parsePublicOrPrivate(args, 0);
      if (!parsed.owned) this.#adopt(openssl.call("oc_key_share", parsed.key, KEY_TYPE.public));
      else this.#adopt(openssl.call("oc_key_type", parsed.key) === KEY_TYPE.public ? parsed.key : shareAndFree(parsed.key, KEY_TYPE.public));
    }

    initJwk(jwk: unknown, namedCurve?: unknown): number {
      check(typeof jwk === "object" && jwk !== null, "initJwk takes an object");
      const fields = jwk as Record<string, unknown>;
      const kty = fields["kty"];
      if (typeof kty !== "string") throw nodeError("ERR_CRYPTO_INVALID_JWK");
      if (kty === "oct") {
        const k = fields["k"];
        if (typeof k !== "string") throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK secret key format");
        this.#secret = decodeBase64(k);
        this.#type = KEY_TYPE.secret;
        return KEY_TYPE.secret;
      }
      if (kty === "RSA") {
        const names = ["n", "e", "d", "p", "q", "dp", "dq", "qi"] as const;
        const [n, e, d] = [fields["n"], fields["e"], fields["d"]];
        if (typeof n !== "string" || typeof e !== "string" || (d !== undefined && typeof d !== "string")) throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK RSA key");
        const isPrivate = typeof d === "string";
        if (isPrivate && names.slice(3).some((name) => typeof fields[name] !== "string")) throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK RSA key");
        const values = (isPrivate ? names : names.slice(0, 2)).map((name) => decodeBase64(String(fields[name])));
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
        this.#adopt(key);
        return this.#type;
      }
      if (kty === "EC") {
        check(typeof namedCurve === "string", "initJwk needs the curve name");
        const [x, y, d] = [fields["x"], fields["y"], fields["d"]];
        if (typeof x !== "string" || typeof y !== "string" || (d !== undefined && typeof d !== "string")) throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK EC key");
        const [xb, yb] = [decodeBase64(x), decodeBase64(y)];
        const db = typeof d === "string" ? decodeBase64(d) : undefined;
        const key = openssl.scoped((a) =>
          openssl.call("oc_key_from_jwk_ec", a.string(namedCurve), a.bytes(xb), xb.byteLength, a.bytes(yb), yb.byteLength, db === undefined ? 0 : a.bytes(db), db === undefined ? -1 : db.byteLength)
        );
        ok(key);
        this.#adopt(key);
        return this.#type;
      }
      throw nodeError("ERR_CRYPTO_INVALID_JWK", `${kty} is not a supported JWK key type`);
    }

    initECRaw(name: unknown, data: unknown): boolean {
      const bytes = deps.bufferBytes(data);
      const key = openssl.scoped((a) => openssl.call("oc_key_init_ec_raw", a.string(String(name)), a.bytes(bytes), bytes.byteLength));
      openssl.check();
      if (key === 0) return false;
      this.#adopt(key);
      return true;
    }

    initECPrivateRaw(name: unknown, data: unknown): boolean {
      const bytes = deps.bufferBytes(data);
      const key = openssl.scoped((a) => openssl.call("oc_key_init_ec_private_raw", a.string(String(name)), a.bytes(bytes), bytes.byteLength));
      openssl.check();
      if (key === 0) return false;
      this.#adopt(key);
      return true;
    }

    initEDRaw(name: unknown, data: unknown, type: unknown): boolean {
      const id = RAW_KEY_IDS.get(String(name).toLowerCase());
      if (id === undefined) return false;
      const bytes = deps.bufferBytes(data);
      const key = openssl.scoped((a) => openssl.call("oc_key_init_ed_raw", id, a.bytes(bytes), bytes.byteLength, Number(type)));
      if (key === 0) return false;
      this.#adopt(key);
      return true;
    }

    initPqcRaw(name: unknown, data: unknown, type: unknown): boolean {
      check(typeof name === "string", "initPqcRaw takes a key name");
      const bytes = deps.bufferBytes(data);
      const key = openssl.scoped((a) => openssl.call("oc_key_init_pqc_raw", a.string(name), a.bytes(bytes), bytes.byteLength, Number(type)));
      if (key === 0) return false;
      this.#adopt(key);
      return true;
    }

    getSymmetricKeySize(): number {
      return this.secret.byteLength;
    }

    getAsymmetricKeyType(): string | undefined {
      const id = openssl.call("oc_key_id", this.key);
      return KEY_TYPE_NAMES.get(id) ?? pqcTypeName(id);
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
        target["kty"] = "oct";
        target["k"] = encodeBase64Url(this.secret);
        return target;
      }
      ok(openssl.call("oc_key_export_jwk", this.key, handleRsaPss === true ? 1 : 0));
      for (const [name, tag, value] of readProps(take())) target[name] = tag === "x" ? encodeBase64Url(hexBytes(value)) : value;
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
      ok(openssl.call("oc_key_raw", this.key, 0));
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

    rawSeed(): Uint8Array {
      check(this.#type === KEY_TYPE.private, "rawSeed takes a private key");
      ok(openssl.call("oc_key_raw_seed", this.key));
      return deps.toBuffer(take());
    }
  }

  /** native/pqc.cc's GetAsymmetricKeyType names, for post-quantum key ids only. */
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
      return { keyObject: true, format: KEY_FORMAT.der, type: 1, ecPointForm: 4, cipher: undefined, passphrase: undefined };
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
  const publicEncoding = (args: readonly unknown[], at: number, generate: boolean): Encoding => formatAndType(args, at, generate);

  /** GetPrivateKeyEncodingFromJs: format, type, then (outside input) a cipher, then a passphrase. */
  const privateEncoding = (args: readonly unknown[], at: number, input: boolean, generate = false): Encoding & { readonly next: number } => {
    const base = formatAndType(args, at, generate);
    let next = at + 2;
    if (base.keyObject) return { ...base, next: next + (input ? 0 : 1) + 1 };
    if (base.format === KEY_FORMAT.rawPrivate || base.format === KEY_FORMAT.rawSeed) return { ...base, next: next + (input ? 0 : 1) + 1 };
    let cipher: string | undefined;
    if (!input) {
      const value = args[next];
      if (typeof value === "string") cipher = value;
      next += 1;
    }
    const pass = args[next];
    const passphrase = deps.isBufferSource(pass) ? deps.bufferBytes(pass).slice() : undefined;
    if (passphrase !== undefined && passphrase.byteLength > 0x7fffffff) throw nodeError("ERR_OUT_OF_RANGE", "passphrase is too big");
    return { ...base, cipher, passphrase, next: next + 1 };
  };

  const passArgs = (a: Allocator, passphrase: Uint8Array | undefined): [number, number] =>
    passphrase === undefined ? [0, -1] : [a.bytes(passphrase), passphrase.byteLength];

  /** GetPrivateKeyFromJs: a key in bytes (parsed now) or a KeyObjectHandle; four slots from `at`. */
  const parsePrivate = (args: readonly unknown[], at: number, allowKeyObject: boolean): KeyArg => {
    const data = args[at];
    if (typeof data === "string" || deps.isBufferSource(data)) {
      const bytes = stringOrBuffer(data);
      const encoding = privateEncoding(args, at + 1, true);
      const key = openssl.scoped((a) => openssl.call("oc_key_parse_private", a.bytes(bytes), bytes.byteLength, encoding.format, encoding.type, ...passArgs(a, encoding.passphrase)));
      ok(key);
      return { key, owned: true, handle: undefined };
    }
    const handle = handleOf(data);
    check(handle !== undefined && allowKeyObject && handle.keyType === KEY_TYPE.private, "a private KeyObjectHandle");
    return { key: handle.key, owned: false, handle };
  };

  /** GetPublicOrPrivateKeyFromJs: four slots from `at`. */
  const parsePublicOrPrivate = (args: readonly unknown[], at: number): KeyArg => {
    const data = args[at];
    if (deps.isBufferSource(data)) {
      const bytes = deps.bufferBytes(data);
      if (bytes.byteLength > 0x7fffffff) throw nodeError("ERR_OUT_OF_RANGE", "keyData is too big");
      const encoding = privateEncoding(args, at + 1, true);
      const key = openssl.scoped((a) =>
        openssl.call("oc_key_parse_public_or_private", a.bytes(bytes), bytes.byteLength, encoding.format, encoding.type, ...passArgs(a, encoding.passphrase))
      );
      ok(key);
      return { key, owned: true, handle: undefined };
    }
    const handle = handleOf(data);
    check(handle !== undefined && handle.keyType !== KEY_TYPE.secret, "an asymmetric KeyObjectHandle");
    return { key: handle.key, owned: false, handle };
  };

  /** Runs `body` with a key argument and frees it after if the call parsed it. */
  const withKey = <T>(arg: KeyArg, body: (key: number) => T): T => {
    try {
      return body(arg.key);
    } finally {
      if (arg.owned) openssl.call("oc_key_free", arg.key);
    }
  };

  const encodeKeyBytes = (bytes: Uint8Array, format: number): unknown => (format === KEY_FORMAT.pem ? new TextDecoder().decode(bytes) : deps.toBuffer(bytes));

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
        openssl.call("oc_key_export_private", handle.key, encoding.format, encoding.type, encoding.cipher === undefined ? 0 : a.string(encoding.cipher), ...passArgs(a, encoding.passphrase))
      )
    );
    const bytes = take();
    return encoding.format === KEY_FORMAT.rawPrivate || encoding.format === KEY_FORMAT.rawSeed ? deps.toBuffer(bytes) : encodeKeyBytes(bytes, encoding.format);
  };

  /** A key pair job's encodings: public format and type, then private format, type, cipher, passphrase. */
  const pairEncodings = (args: readonly unknown[], at: number): { publicEncoding: Encoding; privateEncoding: Encoding } => {
    const pub = publicEncoding(args, at, true);
    const priv = privateEncoding(args, at + 2, false, true);
    if (!priv.keyObject && priv.cipher !== undefined && openssl.scoped((a) => openssl.call("oc_cipher_info", a.string(priv.cipher ?? ""), 0, 0, 0, 0, 0, a.ints(5))) === 0) {
      throw nodeError("ERR_CRYPTO_UNKNOWN_CIPHER");
    }
    openssl.call("oc_out_release");
    return { publicEncoding: pub, privateEncoding: priv };
  };

  /** KeyGenJob<KeyPairGenTraits>: generation is the work; encoding errors are thrown from a sync run(). */
  const keyPairJob = (job: { ondone: unknown }, mode: number, generate: () => number, encodings: ReturnType<typeof pairEncodings>): unknown =>
    runJob(rt, job, mode, () => {
      const key = generate();
      if (key === 0) {
        openssl.call("oc_job_failed", 1);
        openssl.fail();
      }
      const handle = KeyObjectHandle.fromKey(key);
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
    constructor(mode: number, ...args: unknown[]) {
      const [variant, bits, exponent] = args;
      check(typeof variant === "number" && typeof bits === "number" && typeof exponent === "number", "RsaKeyPairGenJob arguments");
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
      const encodings = pairEncodings(args, at);
      this.#run = () => keyPairJob(this, mode, () => openssl.call("oc_keygen_rsa", pss ? 1 : 0, bits, exponent >>> 0, md, mgf1, saltlen), encodings);
    }
    run(): unknown {
      return this.#run();
    }
  }

  class EcKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: number, ...args: unknown[]) {
      const [curve, paramEncoding] = args;
      check(typeof curve === "string" && typeof paramEncoding === "number", "EcKeyPairGenJob arguments");
      const nid = openssl.scoped((a) => openssl.call("oc_curve_id", a.string(curve)));
      if (nid === 0) throw nodeError("ERR_CRYPTO_INVALID_CURVE");
      if (paramEncoding !== 0 && paramEncoding !== 1) throw nodeError("ERR_OUT_OF_RANGE", "Invalid param_encoding specified");
      const encodings = pairEncodings(args, 2);
      this.#run = () => keyPairJob(this, mode, () => openssl.call("oc_keygen_ec", nid, paramEncoding), encodings);
    }
    run(): unknown {
      return this.#run();
    }
  }

  class NidKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: number, ...args: unknown[]) {
      const [id] = args;
      check(typeof id === "number", "NidKeyPairGenJob arguments");
      // As in Node, the id goes to EVPKeyCtxPointer::NewFromID unchecked: an id OpenSSL cannot generate fails the job.
      const encodings = pairEncodings(args, 1);
      this.#run = () => keyPairJob(this, mode, () => openssl.call("oc_keygen_nid", id), encodings);
    }
    run(): unknown {
      return this.#run();
    }
  }

  class DsaKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: number, ...args: unknown[]) {
      const [bits, divisor] = args;
      check(typeof bits === "number" && typeof divisor === "number" && divisor >= -1, "DsaKeyPairGenJob arguments");
      const encodings = pairEncodings(args, 2);
      this.#run = () => keyPairJob(this, mode, () => openssl.call("oc_keygen_dsa", bits, divisor), encodings);
    }
    run(): unknown {
      return this.#run();
    }
  }

  class DhKeyPairGenJob {
    ondone: unknown = undefined;
    readonly #run: () => unknown;
    constructor(mode: number, ...args: unknown[]) {
      let generate: () => number;
      let at: number;
      const first = args[0];
      if (typeof first === "string") {
        if (openssl.scoped((a) => openssl.call("oc_dh_group_exists", a.string(first))) === 0) throw nodeError("ERR_CRYPTO_UNKNOWN_DH_GROUP");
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
          generate = () => openssl.scoped((a) => openssl.call("oc_keygen_dh", 0, a.bytes(prime), prime.byteLength, 0, generator));
        }
        at = 2;
      }
      const encodings = pairEncodings(args, at);
      this.#run = () => keyPairJob(this, mode, generate, encodings);
    }
    run(): unknown {
      return this.#run();
    }
  }

  class SecretKeyGenJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #bits: number;
    constructor(mode: number, bits: number) {
      this.#mode = mode;
      this.#bits = bits;
    }
    run(): unknown {
      return runJob(rt, this, this.#mode, () => {
        const bytes = new Uint8Array(Math.floor(this.#bits / 8));
        deps.fillRandom(bytes);
        return KeyObjectHandle.fromSecret(bytes);
      });
    }
  }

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
      NidKeyPairGenJob,
      DsaKeyPairGenJob,
      DhKeyPairGenJob,
      SecretKeyGenJob,
      getCurves(): string[] {
        openssl.call("oc_get_curves");
        return new TextDecoder().decode(take()).split("\0").filter((name) => name !== "");
      },
      createNativeKeyObjectClass(callback: unknown): unknown {
        check(typeof callback === "function", "callback must be a function");
        class NativeKeyObject {
          constructor(handle: unknown) {
            check(handle instanceof KeyObjectHandle, "NativeKeyObject takes a KeyObjectHandle");
            nativeHandles.set(this, handle);
          }
        }
        return Reflect.apply(callback, undefined, [NativeKeyObject]);
      }
    }
  };
}

export { JOB };
