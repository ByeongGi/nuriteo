// internalBinding('crypto'), symmetric ciphers: CipherBase, getCiphers, and getCipherInfo as
// Node v26.15.1's src/crypto/crypto_cipher.cc exposes them. OpenSSL runs them synchronously in node-native.wasm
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

  /** Whether node-native.wasm's oc_cipher_new takes Node 26's cts_mode and xts_standard (nine arguments). */
  const cipherNewTakesModes = (): boolean =>
    (openssl.wasm as unknown as Record<string, (...args: number[]) => number>)["oc_cipher_new"]!.length >= 9;

  /**
   * CommonInit's setCtsMode / setXtsStandard, for a glue without them: OSSL_CIPHER_PARAM_CTS_MODE is
   * only a CBC-CTS cipher's (default CS1; CipherBase reorders blocks for CS2 and CS3) and
   * "xts_standard" only SM4-XTS's (default GB; IEEE cannot be honoured here).
   */
  const modeProblem = (cipherType: string, ctsMode: unknown, xtsStandard: unknown): Error | undefined => {
    const name = cipherType.toLowerCase();
    if (typeof ctsMode === "string") {
      if (!name.endsWith("-cts"))
        return nodeError("ERR_CRYPTO_UNSUPPORTED_OPERATION", `${cipherType} does not support the ctsMode option`);
    }
    if (typeof xtsStandard === "string") {
      if (name !== "sm4-xts")
        return nodeError("ERR_CRYPTO_UNSUPPORTED_OPERATION", `${cipherType} does not support the xtsStandard option`);
      if (xtsStandard !== "GB")
        return nodeError(
          "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
          "xtsStandard other than GB needs a rebuilt node-native.wasm (oc_cipher_new's xts_standard)"
        );
    }
    return undefined;
  };

  /**
   * NIST SP 800-38A's addendum: CS1 ends with C(n-1)* (d bytes, 0 < d <= 16) then C(n); CS3 always
   * swaps those two, CS2 only when d < 16. `fromCs1` maps CS1 to the variant, else back.
   */
  const ctsSwap = (bytes: Uint8Array, variant: "CS2" | "CS3", fromCs1: boolean): Uint8Array => {
    const length = bytes.byteLength;
    if (length <= 16) return bytes;
    const d = length % 16 === 0 ? 16 : length % 16;
    if (variant === "CS2" && d === 16) return bytes;
    const prefix = length - d - 16;
    const out = new Uint8Array(length);
    out.set(bytes.subarray(0, prefix));
    if (fromCs1) {
      out.set(bytes.subarray(prefix + d), prefix);
      out.set(bytes.subarray(prefix, prefix + d), prefix + 16);
    } else {
      out.set(bytes.subarray(prefix + 16), prefix);
      out.set(bytes.subarray(prefix, prefix + 16), prefix + d);
    }
    return out;
  };

  /** The mode label Cipher::getModeLabel gives a cipher name, undefined for an unknown one. */
  const modeOf = (name: string): string | undefined =>
    openssl.scoped((a) => {
      const ints = a.ints(5);
      if (openssl.call("oc_cipher_info", a.string(name), 0, 0, 0, 0, 0, ints) === 0) return undefined;
      return new TextDecoder().decode(openssl.takeOut()).split("\0")[0];
    });

  class CipherBase {
    #handle = 0;
    #oneShot = false;
    #decipherOneShot = false;
    #updated = false;
    #finalized = false;
    #authenticated = false;
    /** siv_aad_components_, for AES-SIV only. */
    #sivAad: number | undefined;
    #pendingAuthFailed = false;
    #encrypt = false;
    /** OpenSSL's CS2 / CS3 ciphertext order, emulated over the glue's CS1 (when it lacks cts_mode). */
    #ctsReorder: "CS2" | "CS3" | undefined;

    /**
     * CipherBase::New: (encrypt, cipherType, key, iv, authTagLength) or, with Node 26's options, also
     * (ctsMode, xtsStandard), each a string or undefined. authTagLength is a uint32 or -1.
     */
    constructor(
      encrypt: unknown,
      cipherType: unknown,
      key: unknown,
      iv: unknown,
      authTagLength: unknown,
      ...modes: unknown[]
    ) {
      const keyBytes = deps.secretKeyBytes(key);
      if (keyBytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "key is too big");
      const ivBytes = iv === null ? undefined : deps.bufferBytes(iv);
      if (ivBytes !== undefined && ivBytes.byteLength > INT_MAX) throw nodeError("ERR_OUT_OF_RANGE", "iv is too big");
      const mode = modeOf(String(cipherType));
      // InitIv: SIV takes no IV, and GCM-SIV exactly its own IV length.
      const hasIv = ivBytes !== undefined && ivBytes.byteLength > 0;
      if ((mode === "siv" && hasIv) || (mode === "gcm-siv" && (!hasIv || ivBytes.byteLength !== 12))) {
        throw nodeError("ERR_CRYPTO_INVALID_IV", "Invalid initialization vector");
      }
      // InitAuthenticated: SIV modes only take 16-byte tags.
      if (
        (mode === "siv" || mode === "gcm-siv") &&
        typeof authTagLength === "number" &&
        authTagLength >= 0 &&
        authTagLength !== 16
      ) {
        throw nodeError("ERR_CRYPTO_INVALID_AUTH_TAG", `Invalid authentication tag length: ${authTagLength >>> 0}`);
      }
      // InitAuthenticated: GCM, SIV and GCM-SIV default to a 16-byte tag (DEP0182's implicit lengths are gone).
      const tagLength =
        typeof authTagLength === "number" && authTagLength >= 0
          ? authTagLength >>> 0
          : mode === "gcm" || mode === "siv" || mode === "gcm-siv"
            ? 16
            : NO_AUTH_TAG_LENGTH;
      this.#oneShot =
        mode === "wrap" ||
        mode === "xts" ||
        mode === "siv" ||
        mode === "gcm-siv" ||
        String(cipherType).toLowerCase().endsWith("-cts");
      this.#decipherOneShot = encrypt !== true && mode === "ccm";
      this.#authenticated = mode === "siv" || mode === "gcm-siv";
      this.#sivAad = mode === "siv" ? 0 : undefined;
      const [ctsMode, xtsStandard] = [modes[0], modes[1]];
      const hasModes = typeof ctsMode === "string" || typeof xtsStandard === "string";
      const native = cipherNewTakesModes();
      this.#handle = openssl.scoped((a) =>
        openssl.call(
          "oc_cipher_new",
          encrypt === true ? 1 : 0,
          a.string(String(cipherType)),
          a.bytes(keyBytes),
          keyBytes.byteLength,
          ivBytes === undefined ? 0 : a.bytes(ivBytes),
          ivBytes === undefined ? -1 : ivBytes.byteLength,
          tagLength,
          typeof ctsMode === "string" ? a.string(ctsMode) : 0,
          typeof xtsStandard === "string" ? a.string(xtsStandard) : 0
        )
      );
      if (this.#handle === 0) openssl.fail();
      finalizer.register(this, this.#handle, this);
      if (hasModes && !native && ctsMode !== undefined && ctsMode !== "CS1")
        this.#ctsReorder = ctsMode === "CS2" ? "CS2" : "CS3";
      this.#encrypt = encrypt === true;
      if (hasModes && !native) {
        const problem = modeProblem(String(cipherType), ctsMode, xtsStandard);
        if (problem !== undefined) {
          finalizer.unregister(this);
          openssl.call("oc_cipher_free", this.#handle);
          this.#handle = 0;
          throw problem;
        }
      }
    }

    /**
     * CipherBase::Update. CTS, XTS, key wrap, SIV and CCM decryption take their input in one update:
     * a second one is "Trying to add data in unsupported state" (has_one_shot_update_).
     */
    update(data: unknown, encoding: unknown): Uint8Array {
      let bytes = deps.inputBytes(data, encoding);
      if (this.#ctsReorder !== undefined && !this.#encrypt && !this.#updated)
        bytes = ctsSwap(bytes, this.#ctsReorder, false);
      // Final() resets the context, so any later update is kErrorState.
      if (this.#finalized || ((this.#oneShot || this.#decipherOneShot) && this.#updated))
        throw new Error("Trying to add data in unsupported state");
      const ok = openssl.scoped((a) =>
        openssl.call("oc_cipher_update", this.#handle, a.bytes(bytes), bytes.byteLength)
      );
      if (ok === 0) {
        // A SIV decipher's failed authentication surfaces from final(), not here (pending_auth_failed_).
        if (!this.#encrypt && this.#authenticated && !this.#updated) {
          openssl.takeError();
          openssl.call("oc_clear_errors");
          this.#updated = true;
          this.#pendingAuthFailed = true;
          return deps.toBuffer(new Uint8Array(0));
        }
        openssl.fail();
      }
      this.#updated = true;
      const out = openssl.takeOut();
      return deps.toBuffer(
        this.#ctsReorder !== undefined && this.#encrypt ? ctsSwap(out, this.#ctsReorder, true) : out
      );
    }

    /** CipherBase::Final: a one-shot mode that never had its update ends with "Unsupported state". */
    final(): Uint8Array {
      // A CCM decipher's final() only reports update()'s authentication, so it needs that update.
      const ccmWithoutUpdate = this.#decipherOneShot && !this.#updated;
      if (!this.#finalized && ((this.#oneShot && !this.#updated) || this.#pendingAuthFailed || ccmWithoutUpdate)) {
        this.#finalized = true;
        openssl.call("oc_cipher_final", this.#handle);
        openssl.takeError();
        openssl.call("oc_clear_errors");
        throw new Error(
          this.#authenticated || ccmWithoutUpdate
            ? "Unsupported state or unable to authenticate data"
            : "Unsupported state"
        );
      }
      this.#finalized = true;
      if (openssl.call("oc_cipher_final", this.#handle) === 0) openssl.fail();
      return deps.toBuffer(openssl.takeOut());
    }

    setAutoPadding(...args: unknown[]): boolean {
      return (
        openssl.call("oc_cipher_set_auto_padding", this.#handle, args.length < 1 || args[0] === true ? 1 : 0) !== 0
      );
    }

    getAuthTag(): Uint8Array | undefined {
      if (openssl.call("oc_cipher_get_auth_tag", this.#handle) === 0) return undefined;
      return deps.toBuffer(openssl.takeOut());
    }

    setAuthTag(tag: unknown): boolean {
      const bytes = deps.bufferBytes(tag);
      // SIV and GCM-SIV take their tag before their one update.
      if (this.#authenticated && this.#updated) return false;
      const result = openssl.scoped((a) =>
        openssl.call("oc_cipher_set_auth_tag", this.#handle, a.bytes(bytes), bytes.byteLength)
      );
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
      // SetAAD: none after a SIV mode's update, and at most kMaxSivAADComponents (126) for AES-SIV.
      if (this.#authenticated && this.#updated) return false;
      if (this.#sivAad !== undefined && this.#sivAad >= 126) return false;
      const result = openssl.scoped((a) =>
        openssl.call("oc_cipher_set_aad", this.#handle, a.bytes(bytes), bytes.byteLength, Number(plaintextLength))
      );
      if (result === -1) openssl.fail();
      if (result === 1 && this.#sivAad !== undefined) this.#sivAad += 1;
      return result === 1;
    }
  }

  return {
    CipherBase,
    /** CipherBase::GetCiphers: Cipher::ForEach's names, sorted and without duplicates. */
    getCiphers(): string[] {
      openssl.call("oc_get_ciphers");
      const names = new TextDecoder()
        .decode(openssl.takeOut())
        .split("\0")
        .filter((name) => name !== "");
      return [...new Set(names)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    /**
     * GetCipherInfo(nameOrNid, testKeyLength, testIvLength): undefined for an unknown cipher or an
     * unusable test length, else a null-prototype dictionary with every one of mode, name, nid,
     * keyLength, blockSize and ivLength (undefined where the cipher has none).
     */
    getCipherInfo(nameOrNid: unknown, keyLength: unknown, ivLength: unknown): Record<string, unknown> | undefined {
      const isUint32 = (value: unknown): value is number =>
        typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
      if (typeof nameOrNid !== "string" && !(typeof nameOrNid === "number" && Number.isInteger(nameOrNid)))
        throw new Error("crypto binding: getCipherInfo takes a name or a nid");
      return openssl.scoped((a) => {
        const ints = a.ints(5);
        const found = openssl.call(
          "oc_cipher_info",
          typeof nameOrNid === "string" ? a.string(nameOrNid) : 0,
          typeof nameOrNid === "number" ? nameOrNid : 0,
          isUint32(keyLength) ? 1 : 0,
          isUint32(keyLength) ? keyLength | 0 : 0,
          isUint32(ivLength) ? 1 : 0,
          isUint32(ivLength) ? ivLength | 0 : 0,
          ints
        );
        if (found === 0) return undefined;
        const [ivLen = 0, keyLen = 0, blockSize = 0, nid = 0, stream = 0] = a.readInts(ints, 5);
        const [mode = "", name = ""] = new TextDecoder().decode(openssl.takeOut()).split("\0");
        const info: Record<string, unknown> = Object.create(null);
        info["mode"] = mode;
        info["name"] = name.toLowerCase();
        info["nid"] = nid === 0 ? undefined : nid >>> 0;
        info["keyLength"] = keyLen >>> 0;
        info["blockSize"] = stream === 0 ? blockSize >>> 0 : undefined;
        info["ivLength"] = ivLen !== 0 ? ivLen >>> 0 : undefined;
        return info;
      });
    }
  };
}
