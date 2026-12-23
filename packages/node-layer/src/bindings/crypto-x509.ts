// internalBinding('crypto'), X.509: parseX509 and the X509Certificate handle class of
// src/crypto/crypto_x509.cc, over an OpenSSL X509 that native/x509.cc owns by pointer and that is
// freed when its handle is collected.
import { codedError } from "./errors.ts";
import type { Keys } from "./crypto-keys.ts";
import { KEY_TYPE } from "./crypto-keys.ts";
import { readRecord } from "./native-record.ts";
import type { RecordValue } from "./native-record.ts";
import type { OpenSSL } from "./openssl.ts";
import * as structured from "./crypto-x509-der.ts";

/** native/x509.cc's oc_x509_text selectors. */
const TEXT = {
  subject: 0,
  subjectAltName: 1,
  issuer: 2,
  infoAccess: 3,
  validFrom: 4,
  validTo: 5,
  signatureAlgorithm: 6,
  signatureAlgorithmOid: 7,
  serialNumber: 8,
  fingerprint: 9,
  fingerprint256: 10,
  fingerprint512: 11,
  pem: 12,
  raw: 13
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
const isUint32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export type X509Handle = { readonly pointer: number };
export type X509Module = ReturnType<typeof x509Members>;

export function x509Members(openssl: OpenSSL, keys: Keys, deps: X509Deps) {
  const finalizer = new FinalizationRegistry<number>((pointer) => openssl.call("oc_x509_free", pointer));

  /** X509ToObject's legacy object: a plain object whose name objects have no prototype. */
  const legacyOf = (pointer: number): Record<string, unknown> => {
    openssl.call("oc_x509_legacy", pointer);
    const [object] = readRecord(openssl.takeOut(), deps.toBuffer);
    check(
      typeof object === "object" && object !== null && !Array.isArray(object) && !(object instanceof Uint8Array),
      "legacy certificate record"
    );
    return { ...(object as Record<string, RecordValue>) };
  };

  /** A certificate handle's fields: its X509, the DER snapshot of it and its issuers, and its issuer handle. */
  type Fields = {
    readonly pointer: number;
    readonly snapshot: readonly Uint8Array[];
    readonly index: number;
    readonly issuer: X509Certificate | undefined;
  };
  const fields = new WeakMap<object, Fields>();

  const fieldsOf = (value: unknown): Fields => {
    const found = typeof value === "object" && value !== null ? fields.get(value) : undefined;
    if (found === undefined) throw codedError(TypeError, "ERR_INVALID_THIS", "Illegal invocation");
    return found;
  };
  const pointerOf = (value: unknown): number => fieldsOf(value).pointer;

  /** The DER encoding of an X509. */
  const derOf = (pointer: number): Uint8Array => {
    check(openssl.call("oc_x509_text", pointer, TEXT.raw) === 1, "a certificate's DER");
    return openssl.takeOut();
  };
  const parse = (bytes: Uint8Array): number => {
    const pointer = openssl.scoped((a) => openssl.call("oc_x509_parse", a.bytes(bytes), bytes.byteLength));
    if (pointer === 0) openssl.fail();
    return pointer;
  };

  /** Makes `object` a handle over (pointer, snapshot, index, issuer); the pointer's reference is the handle's. */
  const attach = (
    object: object,
    pointer: number,
    snapshot: readonly Uint8Array[],
    index: number,
    issuer: X509Certificate | undefined
  ): void => {
    fields.set(object, { pointer, snapshot, index, issuer });
    finalizer.register(object, pointer);
  };

  /**
   * X509Certificate::New(env, snapshot, index): handles for the certificate at `index` and, chained
   * through getIssuerCert, each one after it, made without running the constructor (C++ makes them
   * from the instance template).
   */
  const fromSnapshot = (snapshot: readonly Uint8Array[], index: number, pointer?: number): X509Certificate => {
    let issuer: X509Certificate | undefined;
    for (let i = snapshot.length - 1; i > index; i -= 1) {
      const object = Object.create(X509Certificate.prototype) as X509Certificate;
      attach(object, parse(snapshot[i] ?? new Uint8Array(0)), snapshot, i, issuer);
      issuer = object;
    }
    const object = Object.create(X509Certificate.prototype) as X509Certificate;
    attach(object, pointer ?? parse(snapshot[index] ?? new Uint8Array(0)), snapshot, index, issuer);
    return object;
  };

  /** X509Certificate::New(env, cert, issuer_chain): a handle over `pointer` (adopted) with issuers from DER. */
  const newCertificate = (pointer: number, issuers: readonly Uint8Array[] = []): X509Certificate =>
    fromSnapshot([derOf(pointer), ...issuers], 0, pointer);

  /** NativeX509Certificate: X509Certificate::NewFromHandle takes a BufferSource or another handle. */
  class X509Certificate {
    constructor(...args: unknown[]) {
      if (args.length === 1 && ArrayBuffer.isView(args[0])) {
        const bytes = deps.bufferBytes(args[0]);
        const pointer = parse(bytes);
        const der = derOf(pointer);
        attach(this, pointer, [der], 0, undefined);
        return;
      }
      const other =
        args.length === 1 && typeof args[0] === "object" && args[0] !== null ? fields.get(args[0]) : undefined;
      if (other === undefined)
        throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "value must be an X509CertificateHandle or BufferSource");
      attach(this, openssl.call("oc_x509_ref", other.pointer), other.snapshot, other.index, other.issuer);
    }

    #text(which: number, decode: (bytes: Uint8Array) => string = (bytes) => utf8.decode(bytes)): string | undefined {
      const found = openssl.call("oc_x509_text", pointerOf(this), which);
      // -1: the error native recorded (a malformed, present subjectAltName: "Failed to format subject alternative name").
      if (found === -1) openssl.fail();
      return found === 0 ? undefined : decode(openssl.takeOut());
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
      return openssl.call("oc_x509_text", pointerOf(this), TEXT.raw) === 0
        ? undefined
        : deps.toBuffer(openssl.takeOut());
    }
    version(): number | undefined {
      return structured.version(derOfThis(this));
    }
    subjectName(): unknown {
      return structured.name(derOfThis(this), true, deps.toBuffer);
    }
    issuerName(): unknown {
      return structured.name(derOfThis(this), false, deps.toBuffer);
    }
    extensions(): unknown {
      return structured.extensions(derOfThis(this), deps.toBuffer);
    }
    tbs(): unknown {
      return structured.tbs(derOfThis(this), deps.toBuffer);
    }
    signature(): unknown {
      return structured.signature(derOfThis(this), deps.toBuffer);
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
      // CheckIP: a NUL or a zone ('%') is no address uv_inet_pton reads.
      if (typeof name === "string" && (name.includes("\0") || name.includes("%")))
        throw codedError(TypeError, "ERR_INVALID_ARG_VALUE", "Invalid name");
      return this.#check(2, name, flags, "Invalid name");
    }
    checkIssued(issuer: unknown): boolean {
      return openssl.call("oc_x509_check_issued", pointerOf(this), pointerOf(issuer)) === 1;
    }
    checkPrivateKey(key: unknown): boolean {
      const handle = keys.handleOf(key);
      check(
        handle !== undefined && handle.keyType === KEY_TYPE.private,
        "checkPrivateKey takes a private KeyObjectHandle"
      );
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
      return fieldsOf(this).issuer;
    }
  }
  // The class's methods are what lib/ reads off NativeX509Certificate.prototype.
  const derOfThis = (value: unknown): Uint8Array => {
    const { snapshot, index } = fieldsOf(value);
    return snapshot[index] ?? new Uint8Array(0);
  };
  let internalConstructor: unknown;

  return {
    X509Certificate,
    legacyOf,
    pointerOf,
    newCertificate,
    derOf,
    /** The InternalX509Certificate constructor lib/ handed back from createX509CertificateClass. */
    internalConstructor: (): unknown => internalConstructor,
    members: {
      parseX509(data: unknown): X509Certificate {
        check(ArrayBuffer.isView(data), "parseX509 takes an ArrayBufferView");
        return newCertificate(parse(deps.bufferBytes(data)));
      },
      createX509CertificateClass(callback: unknown): unknown {
        check(typeof callback === "function", "createX509CertificateClass takes a function");
        const result: unknown = Reflect.apply(callback, undefined, [X509Certificate]);
        check(
          Array.isArray(result) && internalConstructor === undefined,
          "createX509CertificateClass's callback result"
        );
        internalConstructor = result[1];
        return result;
      },
      isX509Certificate(value: unknown): boolean {
        return typeof value === "object" && value !== null && fields.has(value);
      },
      /** X509Certificate::GetSnapshot: the DER of the certificate and its issuers, as Buffers. */
      getX509CertificateSnapshot(value: unknown): Uint8Array[] {
        const found = typeof value === "object" && value !== null ? fields.get(value) : undefined;
        if (found === undefined)
          throw codedError(
            TypeError,
            "ERR_INVALID_ARG_TYPE",
            'The "certificate" argument must be an X509CertificateHandle'
          );
        return found.snapshot.slice(found.index).map((der) => deps.toBuffer(der.slice()));
      },
      /** X509Certificate::ParseSnapshot: a handle chain from DER buffers. */
      parseX509Snapshot(snapshot: unknown): X509Certificate {
        if (!Array.isArray(snapshot))
          throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", 'The "snapshot" argument must be an Array');
        const ders = snapshot.map((entry: unknown) => {
          if (!ArrayBuffer.isView(entry))
            throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", 'The "snapshot" entries must be ArrayBufferViews');
          return deps.bufferBytes(entry).slice();
        });
        if (ders.length === 0)
          throw codedError(Error, "ERR_CRYPTO_OPERATION_FAILED", "Failed to create X.509 certificate snapshot");
        return fromSnapshot(ders, 0);
      },
      /**
       * crypto_pkcs12.cc's ParsePKCS12: [keyHandle | null, certificate | null, [...other certificates]]
       * from a bundle (LoadBIO: a string or view) and an optional passphrase view, through the native
       * export oc_pkcs12_parse.
       */
      parsePKCS12(bundle: unknown, passphrase: unknown): unknown[] {
        const bytes =
          typeof bundle === "string"
            ? new TextEncoder().encode(bundle)
            : ArrayBuffer.isView(bundle)
              ? deps.bufferBytes(bundle)
              : undefined;
        if (bytes === undefined) throw codedError(Error, "ERR_CRYPTO_OPERATION_FAILED", "Unable to read PKCS#12 data");
        let pass: Uint8Array | undefined;
        if (passphrase !== undefined) {
          if (!ArrayBuffer.isView(passphrase))
            throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "passphrase must be a buffer");
          pass = deps.bufferBytes(passphrase);
          if (pass.includes(0))
            throw codedError(TypeError, "ERR_INVALID_ARG_VALUE", "passphrase must not contain null bytes");
        }
        const ok = openssl.scoped((a) =>
          openssl.call(
            "oc_pkcs12_parse",
            a.bytes(bytes),
            bytes.byteLength,
            pass === undefined ? 0 : a.bytes(pass),
            pass === undefined ? -1 : pass.byteLength
          )
        );
        if (ok === 0) openssl.fail();
        const out = openssl.takeOut();
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const [key = 0, cert = 0, ...others] = Array.from({ length: out.byteLength / 4 }, (_, i) =>
          view.getUint32(i * 4, true)
        );
        return [
          key === 0 ? null : keys.KeyObjectHandle.fromKey(key),
          cert === 0 ? null : newCertificate(cert),
          others.map((pointer) => newCertificate(pointer))
        ];
      }
    }
  };
}
