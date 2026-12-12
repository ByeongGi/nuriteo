// internalBinding('crypto'), X.509: parseX509 and the X509Certificate handle class of
// src/crypto/crypto_x509.cc, over an OpenSSL X509 that native/x509.cc owns by pointer and that is
// freed when its handle is collected.
import { codedError } from "./errors.ts";
import type { Keys } from "./crypto-keys.ts";
import { KEY_TYPE } from "./crypto-keys.ts";
import { readRecord } from "./native-record.ts";
import type { RecordValue } from "./native-record.ts";
import type { OpenSSL } from "./openssl.ts";

/** native/x509.cc's oc_x509_text selectors. */
const TEXT = {
  subject: 0, subjectAltName: 1, issuer: 2, infoAccess: 3, validFrom: 4, validTo: 5, signatureAlgorithm: 6, signatureAlgorithmOid: 7,
  serialNumber: 8, fingerprint: 9, fingerprint256: 10, fingerprint512: 11, pem: 12, raw: 13
} as const;

export type X509Deps = {
  readonly bufferBytes: (value: unknown) => Uint8Array;
  readonly toBuffer: (bytes: Uint8Array) => Uint8Array;
};

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}

const utf8 = new TextDecoder();
const latin1 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.byteLength; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return text;
};
const isUint32 = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export type X509Handle = { readonly pointer: number };
export type X509Module = ReturnType<typeof x509Members>;

export function x509Members(openssl: OpenSSL, keys: Keys, deps: X509Deps) {
  const finalizer = new FinalizationRegistry<number>((pointer) => openssl.call("oc_x509_free", pointer));
  const pointers = new WeakMap<object, number>();

  /** X509ToObject's legacy object: a plain object whose name objects have no prototype. */
  const legacyOf = (pointer: number): Record<string, unknown> => {
    openssl.call("oc_x509_legacy", pointer);
    const [object] = readRecord(openssl.takeOut(), deps.toBuffer);
    check(typeof object === "object" && object !== null && !Array.isArray(object) && !(object instanceof Uint8Array), "legacy certificate record");
    return { ...(object as Record<string, RecordValue>) };
  };

  const pointerOf = (value: unknown): number => {
    const pointer = typeof value === "object" && value !== null ? pointers.get(value) : undefined;
    check(pointer !== undefined, "expected an X509Certificate handle");
    return pointer;
  };

  class X509Certificate {
    readonly #issuer: X509Certificate | undefined;

    /** Adopts `pointer` (one reference); `issuer` is the next certificate of a peer's chain. */
    constructor(pointer: number, issuer?: X509Certificate) {
      check(typeof pointer === "number" && pointer !== 0, "X509Certificate is made by parseX509");
      pointers.set(this, pointer);
      finalizer.register(this, pointer);
      this.#issuer = issuer;
    }

    #text(which: number, decode: (bytes: Uint8Array) => string = (bytes) => utf8.decode(bytes)): string | undefined {
      return openssl.call("oc_x509_text", pointerOf(this), which) === 0 ? undefined : decode(openssl.takeOut());
    }

    subject(): string | undefined {
      return this.#text(TEXT.subject);
    }
    subjectAltName(): string | undefined {
      return this.#text(TEXT.subjectAltName);
    }
    issuer(): string | undefined {
      return this.#text(TEXT.issuer);
    }
    infoAccess(): string | undefined {
      return this.#text(TEXT.infoAccess);
    }
    validFrom(): string | undefined {
      return this.#text(TEXT.validFrom);
    }
    validTo(): string | undefined {
      return this.#text(TEXT.validTo);
    }
    validFromDate(): Date {
      return new Date(openssl.call("oc_x509_time", pointerOf(this), 0) * 1000);
    }
    validToDate(): Date {
      return new Date(openssl.call("oc_x509_time", pointerOf(this), 1) * 1000);
    }
    signatureAlgorithm(): string | undefined {
      return this.#text(TEXT.signatureAlgorithm);
    }
    signatureAlgorithmOid(): string | undefined {
      return this.#text(TEXT.signatureAlgorithmOid);
    }
    fingerprint(): string | undefined {
      return this.#text(TEXT.fingerprint, latin1);
    }
    fingerprint256(): string | undefined {
      return this.#text(TEXT.fingerprint256, latin1);
    }
    fingerprint512(): string | undefined {
      return this.#text(TEXT.fingerprint512, latin1);
    }
    keyUsage(): string[] | undefined {
      if (openssl.call("oc_x509_key_usage", pointerOf(this)) === 0) return undefined;
      return latin1(openssl.takeOut()).split("\0").slice(0, -1);
    }
    serialNumber(): string | undefined {
      return this.#text(TEXT.serialNumber);
    }
    pem(): string | undefined {
      return this.#text(TEXT.pem);
    }
    raw(): Uint8Array | undefined {
      return openssl.call("oc_x509_text", pointerOf(this), TEXT.raw) === 0 ? undefined : deps.toBuffer(openssl.takeOut());
    }
    publicKey(): unknown {
      const key = openssl.call("oc_x509_public_key", pointerOf(this));
      if (key === 0) openssl.fail();
      return keys.KeyObjectHandle.fromKey(key);
    }
    checkCA(): boolean {
      return openssl.call("oc_x509_check_ca", pointerOf(this)) === 1;
    }
    #check(which: number, name: unknown, flags: unknown, invalid: string): string | undefined {
      check(typeof name === "string", "name must be a string");
      check(isUint32(flags), "flags must be a uint32");
      const result = openssl.scoped((a) => {
        const bytes = new TextEncoder().encode(name);
        return openssl.call("oc_x509_check", pointerOf(this), which, a.bytes(bytes), bytes.byteLength, flags);
      });
      if (result === 1) {
        const peername = openssl.takeOut();
        return peername.byteLength > 0 ? latin1(peername) : name;
      }
      if (result === 0) return undefined;
      if (result === -1) throw codedError(TypeError, "ERR_INVALID_ARG_VALUE", invalid);
      throw codedError(Error, "ERR_CRYPTO_OPERATION_FAILED", "Operation failed");
    }
    checkHost(name: unknown, flags: unknown): string | undefined {
      return this.#check(0, name, flags, "Invalid name");
    }
    checkEmail(name: unknown, flags: unknown): string | undefined {
      return this.#check(1, name, flags, "Invalid name");
    }
    checkIP(name: unknown, flags: unknown): string | undefined {
      return this.#check(2, name, flags, "Invalid IP");
    }
    checkIssued(issuer: unknown): boolean {
      return openssl.call("oc_x509_check_issued", pointerOf(this), pointerOf(issuer)) === 1;
    }
    checkPrivateKey(key: unknown): boolean {
      const handle = keys.handleOf(key);
      check(handle !== undefined && handle.keyType === KEY_TYPE.private, "checkPrivateKey takes a private KeyObjectHandle");
      return openssl.call("oc_x509_check_private_key", pointerOf(this), handle.key) === 1;
    }
    verify(key: unknown): boolean {
      const handle = keys.handleOf(key);
      check(handle !== undefined && handle.keyType !== KEY_TYPE.secret, "verify takes an asymmetric KeyObjectHandle");
      return openssl.call("oc_x509_verify", pointerOf(this), handle.key) === 1;
    }
    toLegacy(): Record<string, unknown> {
      return legacyOf(pointerOf(this));
    }
    getIssuerCert(): X509Certificate | undefined {
      return this.#issuer;
    }
  }

  return {
    X509Certificate,
    legacyOf,
    pointerOf,
    members: {
      parseX509(data: unknown): X509Certificate {
        check(ArrayBuffer.isView(data), "parseX509 takes an ArrayBufferView");
        const bytes = deps.bufferBytes(data);
        const pointer = openssl.scoped((a) => openssl.call("oc_x509_parse", a.bytes(bytes), bytes.byteLength));
        if (pointer === 0) openssl.fail();
        return new X509Certificate(pointer);
      }
    }
  };
}
