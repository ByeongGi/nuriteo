// internalBinding('crypto'), secret keys: KeyObjectHandle for kKeyTypeSecret, SecretKeyGenJob,
// HashJob, HmacJob, and AESCipherJob, as src/crypto/crypto_{keys,keygen,hash,hmac,aes}.cc expose
// them to lib/internal/crypto. Keys are their bytes; generation and digests run here. AES runs in
// the browser's SubtleCrypto, which is asynchronous, so AESCipherJob works in kCryptoJobAsync mode
// (every crypto.subtle call) and refuses kCryptoJobSync. Asymmetric keys are not here.
import type { Runtime } from "../runtime.ts";
import { codedError } from "./errors.ts";

const JOB = { async: 0, sync: 1 } as const;
const KEY_TYPE_SECRET = 0;
const CIPHER_ENCRYPT = 0;

/** kKeyVariantAES_* in order: the WebCrypto name and key size of each. */
const AES_VARIANTS = (["AES-CTR", "AES-CBC", "AES-GCM", "AES-KW", "AES-OCB"] as const).flatMap((name) => [128, 192, 256].map((bits) => ({ name, bits })));

export type SecretKeyDeps = {
  readonly fillRandom: (into: Uint8Array) => void;
  /** The digest of `data` by a Node hash name, `length` bytes for an XOF. */
  readonly digest: (algorithm: string, data: Uint8Array, length: number | undefined) => Uint8Array;
  readonly hmac: (algorithm: string, key: Uint8Array, data: Uint8Array) => Uint8Array;
  /** A view's bytes, copied out of shared memory where SubtleCrypto would refuse them. */
  readonly bytes: (source: unknown) => Uint8Array;
  /** A Node Buffer over `bytes`. */
  readonly toBuffer: (bytes: Uint8Array) => Uint8Array;
};

const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64url = (text: string): Uint8Array => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
const arrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;
/** The worker's own SubtleCrypto, taken before Node's bootstrap puts its webcrypto on the global. */
const hostSubtle: SubtleCrypto | undefined = globalThis.crypto?.subtle;

export function secretKeyMembers(rt: Runtime, deps: SecretKeyDeps): Record<string, unknown> {
  /** Runs `work` off the current call, then hands its result to the job's `ondone` as libuv's after-work callback would. */
  const complete = (job: { ondone: unknown }, work: () => Promise<unknown> | unknown): void => {
    const handle = {};
    rt.loop.ref(handle);
    const finish = (error: unknown, result: unknown): void => {
      rt.loop.unref(handle);
      rt.loop.callback(() => {
        const ondone = job.ondone;
        if (typeof ondone === "function") Reflect.apply(ondone, job, error === undefined ? [undefined, result] : [error]);
      });
    };
    rt.loop.post(() => {
      Promise.resolve()
        .then(work)
        .then(
          (result) => finish(undefined, result),
          (error: unknown) => finish(error instanceof Error ? error : new Error(String(error)), undefined)
        );
    });
  };
  /** A job's run(): [err, result] synchronously, or undefined after scheduling `ondone`. */
  const runJob = (job: { ondone: unknown }, mode: number, work: () => Promise<unknown> | unknown): unknown => {
    if (mode === JOB.async) {
      complete(job, work);
      return undefined;
    }
    try {
      const result = work();
      if (result instanceof Promise) throw codedError(Error, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED", "this crypto job runs only asynchronously in the node layer (it uses the browser's SubtleCrypto)");
      return [undefined, result];
    } catch (error) {
      return [error, undefined];
    }
  };

  class KeyObjectHandle {
    #secret: Uint8Array | undefined;

    get secret(): Uint8Array {
      if (this.#secret === undefined) throw codedError(Error, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED", "only secret keys are implemented by the node layer");
      return this.#secret;
    }

    static fromSecret(bytes: Uint8Array): KeyObjectHandle {
      const handle = new KeyObjectHandle();
      handle.#secret = bytes;
      return handle;
    }

    init(type: unknown, key: unknown): void {
      if (type !== KEY_TYPE_SECRET) throw codedError(Error, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED", "public and private keys are not implemented by the node layer");
      this.#secret = deps.bytes(key).slice();
    }

    initJwk(jwk: unknown): number {
      const { kty, k } = Object(jwk) as { kty?: unknown; k?: unknown };
      if (kty !== "oct") throw codedError(Error, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED", `JWK keys of kty ${String(kty)} are not implemented by the node layer`);
      if (typeof k !== "string") throw codedError(TypeError, "ERR_CRYPTO_INVALID_JWK", "Invalid JWK secret key format");
      this.#secret = fromBase64url(k);
      return KEY_TYPE_SECRET;
    }

    keyDetail(detail: Record<string, unknown>): Record<string, unknown> {
      detail["length"] = this.secret.byteLength * 8;
      return detail;
    }

    getSymmetricKeySize(): number {
      return this.secret.byteLength;
    }

    export(): Uint8Array {
      return deps.toBuffer(this.secret.slice());
    }

    exportJwk(jwk: Record<string, unknown>): Record<string, unknown> {
      jwk["kty"] = "oct";
      jwk["k"] = base64url(this.secret);
      return jwk;
    }

    equals(other: unknown): boolean {
      const theirs = other instanceof KeyObjectHandle ? other.secret : undefined;
      const mine = this.secret;
      if (theirs === undefined || theirs.byteLength !== mine.byteLength) return false;
      let difference = 0;
      for (let i = 0; i < mine.byteLength; i += 1) difference |= (mine[i] ?? 0) ^ (theirs[i] ?? 0);
      return difference === 0;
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
      return runJob(this, this.#mode, () => {
        const bytes = new Uint8Array(Math.floor(this.#bits / 8));
        deps.fillRandom(bytes);
        return KeyObjectHandle.fromSecret(bytes);
      });
    }
  }

  class HashJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #algorithm: string;
    readonly #data: Uint8Array<ArrayBuffer>;
    readonly #length: number | undefined;
    constructor(mode: number, algorithm: string, data: unknown, length?: number) {
      this.#mode = mode;
      this.#algorithm = algorithm;
      this.#data = deps.bytes(data).slice();
      this.#length = length === undefined ? undefined : length / 8;
    }
    run(): unknown {
      return runJob(this, this.#mode, () => arrayBuffer(deps.digest(this.#algorithm, this.#data, this.#length)));
    }
  }

  class HmacJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #sign: boolean;
    readonly #algorithm: string;
    readonly #key: Uint8Array<ArrayBuffer>;
    readonly #data: Uint8Array<ArrayBuffer>;
    readonly #signature: Uint8Array | undefined;
    constructor(mode: number, signMode: number, algorithm: string, handle: KeyObjectHandle, data: unknown, signature?: unknown) {
      this.#mode = mode;
      this.#sign = signMode === 0;
      this.#algorithm = algorithm;
      this.#key = handle.secret.slice();
      this.#data = deps.bytes(data).slice();
      this.#signature = signature === undefined ? undefined : deps.bytes(signature).slice();
    }
    run(): unknown {
      return runJob(this, this.#mode, () => {
        const mac = deps.hmac(this.#algorithm, this.#key, this.#data);
        if (this.#sign) return arrayBuffer(mac);
        const signature = this.#signature ?? new Uint8Array(0);
        let difference = signature.byteLength ^ mac.byteLength;
        for (let i = 0; i < Math.min(mac.byteLength, signature.byteLength); i += 1) difference |= (mac[i] ?? 0) ^ (signature[i] ?? 0);
        return difference === 0;
      });
    }
  }

  class AESCipherJob {
    ondone: unknown = undefined;
    readonly #mode: number;
    readonly #encrypt: boolean;
    readonly #key: Uint8Array<ArrayBuffer>;
    readonly #data: Uint8Array<ArrayBuffer>;
    readonly #variant: { readonly name: string; readonly bits: number } | undefined;
    readonly #params: Record<string, unknown>;
    constructor(mode: number, cipherMode: number, handle: KeyObjectHandle, data: unknown, variant: number, ivOrCounter?: unknown, tagOrLength?: number, additionalData?: unknown) {
      this.#mode = mode;
      this.#encrypt = cipherMode === CIPHER_ENCRYPT;
      this.#key = handle.secret.slice();
      this.#data = deps.bytes(data).slice();
      this.#variant = AES_VARIANTS[variant];
      const name = this.#variant?.name;
      const copy = (value: unknown): Uint8Array | undefined => (value === undefined ? undefined : deps.bytes(value).slice());
      this.#params =
        name === "AES-CTR"
          ? { name, counter: copy(ivOrCounter), length: tagOrLength }
          : name === "AES-GCM"
            ? { name, iv: copy(ivOrCounter), tagLength: (tagOrLength ?? 16) * 8, ...(additionalData === undefined ? {} : { additionalData: copy(additionalData) }) }
            : { name, iv: copy(ivOrCounter) };
    }
    run(): unknown {
      return runJob(this, this.#mode, async () => {
        const variant = this.#variant;
        if (variant === undefined || variant.name === "AES-KW" || variant.name === "AES-OCB") {
          throw codedError(Error, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED", `${variant?.name ?? "this AES variant"} is not implemented by the node layer`);
        }
        if (hostSubtle === undefined) throw new Error("this worker has no SubtleCrypto");
        const key = await hostSubtle.importKey("raw", this.#key.slice(), { name: variant.name }, false, [this.#encrypt ? "encrypt" : "decrypt"]);
        const params = this.#params as unknown as AlgorithmIdentifier;
        return this.#encrypt ? hostSubtle.encrypt(params, key, this.#data) : hostSubtle.decrypt(params, key, this.#data);
      });
    }
  }

  return { KeyObjectHandle, SecretKeyGenJob, HashJob, HmacJob, AESCipherJob };
}
