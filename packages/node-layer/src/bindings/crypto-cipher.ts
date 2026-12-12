// internalBinding('crypto'), symmetric ciphers: CipherBase, getCiphers, and getCipherInfo as
// src/crypto/crypto_cipher.cc exposes them. OpenSSL runs them synchronously in node-native.wasm
// (native/openssl.cc keeps each EVP_CIPHER_CTX); this file is the V8 half of that C++.
import { nodeError } from "./openssl.ts";
import type { OpenSSL } from "./openssl.ts";

export type CipherDeps = {
  /** ByteSource::FromSecretKeyBytes: a secret KeyObjectHandle's bytes or a buffer source's. */
  readonly secretKeyBytes: (value: unknown) => Uint8Array;
  /** ArrayBufferOrViewContents: a buffer source's bytes. */
  readonly bufferBytes: (value: unknown) => Uint8Array;
  /** The bytes Decode<T> hands update(): a string in its encoding, else the view's bytes. */
  readonly inputBytes: (data: unknown, encoding: unknown) => Uint8Array;
  readonly toBuffer: (bytes: Uint8Array) => Uint8Array;
  /** ProcessEmitDeprecationWarning. */
  readonly deprecate: (message: string, code: string) => void;
};

const NO_AUTH_TAG_LENGTH = 0xffffffff;
const INT_MAX = 0x7fffffff;

export function cipherMembers(openssl: OpenSSL, deps: CipherDeps): Record<string, unknown> {
  const finalizer = new FinalizationRegistry<number>((handle) => openssl.call("oc_cipher_free", handle));

  class CipherBase {
    #handle = 0;

    constructor(encrypt: unknown, cipherType: unknown, key: unknown, iv: unknown, authTagLength: unknown) {
      const keyBytes = deps.secretKeyBytes(key);
      if (keyBytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "key is too big");
      const ivBytes = iv === null ? undefined : deps.bufferBytes(iv);
      const tagLength = typeof authTagLength === "number" && authTagLength >= 0 ? authTagLength >>> 0 : NO_AUTH_TAG_LENGTH;
      this.#handle = openssl.scoped((a) =>
        openssl.call("oc_cipher_new", 
          (encrypt === true ? 1 : 0),
          a.string(String(cipherType)),
          a.bytes(keyBytes),
          keyBytes.byteLength,
          (ivBytes === undefined ? 0 : a.bytes(ivBytes)),
          (ivBytes === undefined ? -1 : ivBytes.byteLength),
          tagLength
        )
      );
      if (this.#handle === 0) openssl.fail();
      finalizer.register(this, this.#handle, this);
    }

    update(data: unknown, encoding: unknown): Uint8Array {
      const bytes = deps.inputBytes(data, encoding);
      const ok = openssl.scoped((a) => openssl.call("oc_cipher_update", this.#handle, a.bytes(bytes), bytes.byteLength));
      if (ok === 0) openssl.fail();
      return deps.toBuffer(openssl.takeOut());
    }

    final(): Uint8Array {
      if (openssl.call("oc_cipher_final", this.#handle) === 0) openssl.fail();
      return deps.toBuffer(openssl.takeOut());
    }

    setAutoPadding(...args: unknown[]): boolean {
      return openssl.call("oc_cipher_set_auto_padding", this.#handle, (args.length < 1 || args[0] === true ? 1 : 0)) !== 0;
    }

    getAuthTag(): Uint8Array | undefined {
      if (openssl.call("oc_cipher_get_auth_tag", this.#handle) === 0) return undefined;
      return deps.toBuffer(openssl.takeOut());
    }

    setAuthTag(tag: unknown): boolean {
      const bytes = deps.bufferBytes(tag);
      const result = openssl.scoped((a) => openssl.call("oc_cipher_set_auth_tag", this.#handle, a.bytes(bytes), bytes.byteLength));
      if (result === -1) openssl.fail();
      if (result === 2) {
        deps.deprecate(
          "Using AES-GCM authentication tags of less than 128 bits without specifying the authTagLength option when initializing decryption is deprecated.",
          "DEP0182"
        );
      }
      return result !== 0;
    }

    setAAD(data: unknown, plaintextLength: unknown): boolean {
      const bytes = deps.bufferBytes(data);
      const result = openssl.scoped((a) =>
        openssl.call("oc_cipher_set_aad", this.#handle, a.bytes(bytes), bytes.byteLength, Number(plaintextLength))
      );
      if (result === -1) openssl.fail();
      return result === 1;
    }
  }

  return {
    CipherBase,
    getCiphers(): string[] {
      openssl.call("oc_get_ciphers");
      return new TextDecoder().decode(openssl.takeOut()).split("\0").filter((name) => name !== "");
    },
    getCipherInfo(info: Record<string, unknown>, nameOrNid: unknown, keyLength: unknown, ivLength: unknown): Record<string, unknown> | undefined {
      const isInt32 = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= -0x80000000 && value <= INT_MAX;
      return openssl.scoped((a) => {
        const ints = a.ints(5);
        const found = openssl.call("oc_cipher_info", 
          (typeof nameOrNid === "string" ? a.string(nameOrNid) : 0),
          (typeof nameOrNid === "number" ? nameOrNid : 0),
          (isInt32(keyLength) ? 1 : 0),
          (isInt32(keyLength) ? keyLength : 0),
          (isInt32(ivLength) ? 1 : 0),
          (isInt32(ivLength) ? ivLength : 0),
          ints
        );
        if (found === 0) return undefined;
        const [ivLen = 0, keyLen = 0, blockSize = 0, nid = 0, stream = 0] = a.readInts(ints, 5);
        const [mode = "", name = ""] = new TextDecoder().decode(openssl.takeOut()).split("\0");
        if (mode !== "") info["mode"] = mode;
        info["name"] = name;
        info["nid"] = nid;
        if (stream === 0) info["blockSize"] = blockSize;
        if (ivLen !== 0) info["ivLength"] = ivLen;
        info["keyLength"] = keyLen;
        return info;
      });
    }
  };
}
