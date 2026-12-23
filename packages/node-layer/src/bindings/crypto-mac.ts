// internalBinding('crypto'), OpenSSL's EVP_MAC as Node v26.15.1's src/crypto/crypto_mac.cc exposes it
// to lib/internal/crypto/provider_mac.js (crypto.createMac, crypto.getMacs): Mac, getMacs, and
// getCachedMacAliases, with the MacCache whose ids lib/ keeps by alias (getMacCache, getCachedMacId).
//
// With node-native.wasm's oc_mac_* exports (native/digest.cc) every MAC OpenSSL provides runs there.
// A wasm without them still gets getMacs and getCachedMacAliases from the default provider's MAC names
// (OpenSSL 3.5), and a Mac for HMAC (over oc_dg_hmac_*) and KMAC128/KMAC256 (over oc_kmac); the other
// MACs throw ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED there.
import { codedError } from "./errors.ts";
import type { OpenSSL } from "./openssl.ts";

export type MacDeps = {
  /** A buffer source's bytes (a view, not a copy). */
  readonly bufferBytes: (value: unknown) => Uint8Array;
  readonly isBufferSource: (value: unknown) => boolean;
  /** A secret KeyObjectHandle's bytes. */
  readonly secretOf: (handle: unknown) => Uint8Array;
  /** The bytes Decode<Mac> hands MacUpdate: a string in its encoding, else the view's bytes. */
  readonly inputBytes: (data: unknown, encoding: unknown) => Uint8Array;
  /** ParseEncoding(args[0], BUFFER) and StringBytes::Encode: a new Buffer, else a string. */
  readonly encode: (bytes: Uint8Array, encoding: unknown) => Uint8Array | string;
  /** An HMAC over the digest named, keyed (Hmac::HmacInit), for the fallback; throws as HmacInit does. */
  readonly hmac: (digest: string, key: Uint8Array) => { update(bytes: Uint8Array): boolean; digest(): Uint8Array };
  /** Whether a digest name resolves (Digest::FromName). */
  readonly hasDigest: (name: string) => boolean;
};

/** The glue native/digest.cc exports for MACs (see the port's report for their contract). */
type MacExports = {
  readonly oc_mac_names: () => void;
  readonly oc_mac_cached_aliases: () => void;
  readonly oc_mac_update: (ctx: number, data: number, length: number) => number;
  readonly oc_mac_final: (ctx: number, size: number, hasOutputLength: number) => number;
  readonly oc_mac_free: (ctx: number) => void;
};

const INT32_MIN = -0x80000000;
const INT_MAX = 0x7fffffff;
const CHUNK = 1 << 20;
/** Buffer::kMaxLength. */
const BUFFER_MAX_LENGTH = 2 ** 53 - 1;

/**
 * The MACs OpenSSL 3.5's default provider offers, each with the names EVP_MAC_names_do_all gives it, and
 * the OSSL_PARAMs its EVP_MAC_CTX settles (EVP_MAC_CTX_settable_params) that Mac can pass, for the
 * fallback. Kinds are ncrypto::MacKind's: the options a MAC requires.
 */
const DEFAULT_MACS: readonly {
  readonly names: readonly string[];
  readonly kind: "hmac" | "cmac" | "gmac" | "other";
  readonly settable: readonly string[];
  readonly size?: number;
}[] = [
  { names: ["HMAC"], kind: "hmac", settable: ["digest"] },
  { names: ["SIPHASH"], kind: "other", settable: ["outputLength"] },
  { names: ["POLY1305"], kind: "other", settable: [] },
  { names: ["CMAC"], kind: "cmac", settable: ["cipher"] },
  {
    names: ["BLAKE2BMAC", "1.3.6.1.4.1.1722.12.2.1"],
    kind: "other",
    settable: ["customization", "salt", "outputLength"]
  },
  {
    names: ["BLAKE2SMAC", "1.3.6.1.4.1.1722.12.2.2"],
    kind: "other",
    settable: ["customization", "salt", "outputLength"]
  },
  { names: ["GMAC", "1.0.9797.3.4"], kind: "gmac", settable: ["cipher", "iv"] },
  {
    names: ["KMAC-128", "KMAC128", "2.16.840.1.101.3.4.2.19"],
    kind: "other",
    settable: ["customization", "outputLength"],
    size: 32
  },
  {
    names: ["KMAC-256", "KMAC256", "2.16.840.1.101.3.4.2.20"],
    kind: "other",
    settable: ["customization", "outputLength"],
    size: 64
  }
];

/** SaveMacName: the lowercased names, without the dotted-decimal OIDs, sorted, once each. */
const MAC_NAMES = [
  ...new Set(
    DEFAULT_MACS.flatMap((mac) => mac.names)
      .filter((name) => !/^[0-9.]*\.[0-9.]*$/.test(name))
      .map((name) => name.toLowerCase())
  )
].sort();

/** The Mac constructor's arguments after the cache: (name, id, cache, key, digest[, cipher, iv, customization, salt, outputLength]). */
type MacOptions = {
  readonly name: string;
  readonly key: Uint8Array;
  readonly digest: string | undefined;
  readonly cipher: string | undefined;
  readonly iv: Uint8Array | undefined;
  readonly customization: Uint8Array | undefined;
  readonly salt: Uint8Array | undefined;
  readonly outputLength: number | undefined;
};

type MacState = { update(bytes: Uint8Array): boolean; final(): Uint8Array; free(): void };

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}
const isUint32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const isInt32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= INT32_MIN && value <= INT_MAX;
const invalidArg = (message: string): Error => codedError(TypeError, "ERR_INVALID_ARG_VALUE", message);

export function macMembers(openssl: OpenSSL, deps: MacDeps): Record<string, unknown> {
  const wasm = openssl.native.exports as unknown as Partial<MacExports>;
  const hasNative =
    typeof wasm.oc_mac_names === "function" && typeof (wasm as Record<string, unknown>)["oc_mac_new"] === "function";

  /** ThrowCryptoError for one OpenSSL error, decorated as error::Decorate does. */
  const opensslError = (packed: number, text: string): Error => {
    const error = new Error(`error:${packed.toString(16).toUpperCase().padStart(8, "0")}:${text}`);
    openssl.decorate(error, packed);
    return error;
  };

  /** The fallback's MacCache: an alias's id, case-insensitively, and every alias recorded so far. */
  const fallbackIds = new Map<string, number>();
  const fallbackAliases = new Map<string, number>();
  const fallbackEntries: (typeof DEFAULT_MACS)[number][] = [];
  /** MacCache::insert by a name: the MAC's id, all its names becoming aliases with the name searched. */
  const fallbackLookup = (name: string): number => {
    const known = fallbackIds.get(name.toUpperCase());
    if (known !== undefined) return known;
    const mac = DEFAULT_MACS.find((entry) => entry.names.some((alias) => alias.toUpperCase() === name.toUpperCase()));
    if (mac === undefined) return -1;
    const id = fallbackEntries.push(mac) - 1;
    for (const alias of [...mac.names, name]) {
      if (fallbackIds.has(alias.toUpperCase())) continue;
      fallbackIds.set(alias.toUpperCase(), id);
      fallbackAliases.set(alias, id);
    }
    return id;
  };

  const namesFrom = (): string[] => {
    const text = String.fromCharCode(...openssl.takeOut());
    return text.split("\0").slice(0, -1);
  };

  /** Mac::New in the glue: the EVP_MAC_CTX and its output size, recording the cache id lib/ keeps. */
  const nativeState = (options: MacOptions, cacheId: number, cache: object): MacState => {
    const [ctx, id, size] = openssl.scoped((a) => {
      const optional = (bytes: Uint8Array | undefined): [number, number] =>
        bytes === undefined ? [0, -1] : [a.bytes(bytes), bytes.byteLength];
      const ints = a.ints(2);
      const created = openssl.call(
        "oc_mac_new",
        a.string(options.name),
        cacheId,
        options.digest === undefined ? 0 : a.string(options.digest),
        options.cipher === undefined ? 0 : a.string(options.cipher),
        a.bytes(options.key),
        options.key.byteLength,
        ...optional(options.iv),
        ...optional(options.customization),
        ...optional(options.salt),
        options.outputLength === undefined ? 0 : 1,
        options.outputLength ?? 0,
        ints
      );
      if (created === 0) openssl.fail();
      const [recorded = -1, outputSize = 0] = a.readInts(ints, 2);
      return [created, recorded, outputSize >>> 0] as const;
    });
    if (id !== -1) Reflect.set(cache, options.name, id);
    return {
      update: (bytes) => {
        for (let at = 0; at < bytes.byteLength; at += CHUNK) {
          const part = bytes.subarray(at, Math.min(at + CHUNK, bytes.byteLength));
          const ok = openssl.scoped((a) => (wasm.oc_mac_update ?? (() => 0))(ctx, a.bytes(part), part.byteLength));
          if (ok === 0) {
            openssl.check();
            return false;
          }
        }
        return true;
      },
      final: () => {
        if ((wasm.oc_mac_final ?? (() => 0))(ctx, size, options.outputLength === undefined ? 0 : 1) === 0)
          openssl.fail();
        return openssl.takeOut();
      },
      free: () => wasm.oc_mac_free?.(ctx)
    };
  };

  /** InitializeMacContext over the fallback's MACs. */
  const fallbackState = (options: MacOptions, cacheId: number, cache: object): MacState => {
    let id = cacheId !== -1 && cacheId < fallbackEntries.length ? cacheId : -1;
    if (id === -1) {
      id = fallbackLookup(options.name);
      if (id !== -1) Reflect.set(cache, options.name, id);
    }
    const mac = fallbackEntries[id];
    if (mac === undefined) throw codedError(TypeError, "ERR_CRYPTO_INVALID_MAC", `Invalid MAC: ${options.name}`);
    if (mac.kind === "hmac" && options.digest === undefined)
      throw invalidArg("The property 'options.digest' is required for HMAC");
    if (mac.kind === "cmac" && options.cipher === undefined)
      throw invalidArg("The property 'options.cipher' is required for CMAC");
    if (mac.kind === "gmac") {
      if (options.cipher === undefined) throw invalidArg("The property 'options.cipher' is required for GMAC");
      if (options.iv === undefined || options.iv.byteLength === 0)
        throw invalidArg("The property 'options.iv' must be non-empty for GMAC");
    }
    for (const option of ["digest", "cipher", "iv", "customization", "salt", "outputLength"] as const) {
      if (options[option] !== undefined && !mac.settable.includes(option))
        throw invalidArg(`The property 'options.${option}' is not supported by MAC ${options.name}`);
    }
    if (options.outputLength !== undefined && options.outputLength > BUFFER_MAX_LENGTH)
      throw codedError(RangeError, "ERR_BUFFER_TOO_LARGE", "Cannot create a Buffer larger than 9007199254740991 bytes");
    const primary = mac.names[0] ?? "";
    if (primary === "HMAC") {
      const digest = options.digest ?? "";
      if (!deps.hasDigest(digest)) throw opensslError(0x0308010c, "digital envelope routines::unsupported");
      const hmac = deps.hmac(digest, options.key);
      return { update: (bytes) => hmac.update(bytes), final: () => hmac.digest(), free: () => undefined };
    }
    if (primary === "KMAC-128" || primary === "KMAC-256") {
      // KMAC_MIN_KEY and KMAC_MAX_KEY (providers/implementations/macs/kmac_prov.c).
      if (options.key.byteLength < 4 || options.key.byteLength > 512)
        throw opensslError(0x1c800069, "Provider routines::invalid key length");
      const length = options.outputLength ?? mac.size ?? 0;
      const custom = options.customization ?? new Uint8Array(0);
      const parts: Uint8Array[] = [];
      return {
        update: (bytes) => {
          parts.push(bytes.slice());
          return true;
        },
        final: () => {
          const data = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
          let at = 0;
          for (const part of parts) {
            data.set(part, at);
            at += part.byteLength;
          }
          if (length === 0) return new Uint8Array(0);
          const ok = openssl.scoped((a) =>
            openssl.call(
              "oc_kmac",
              primary === "KMAC-256" ? 1 : 0,
              a.bytes(options.key),
              options.key.byteLength,
              a.bytes(custom),
              custom.byteLength,
              length,
              a.bytes(data),
              data.byteLength
            )
          );
          if (ok === 0) throw codedError(Error, "ERR_CRYPTO_OPERATION_FAILED", "Failed to finalize MAC");
          return openssl.takeOut();
        },
        free: () => undefined
      };
    }
    throw codedError(
      Error,
      "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED",
      `the node layer's node-native.wasm has no oc_mac_* exports, which MAC ${options.name} needs`
    );
  };

  /** new Mac(algorithm, algorithmId, algorithmCache, key, digest[, cipher, iv, customization, salt, outputLength]). */
  class Mac {
    #state: MacState | undefined;

    constructor(...args: unknown[]) {
      check(args.length === 5 || args.length === 10, "Mac takes 5 or 10 arguments");
      const [name, cacheId, cache, key, digest, cipher, iv, customization, salt, outputLength] = args;
      check(
        typeof name === "string" && isInt32(cacheId) && typeof cache === "object" && cache !== null,
        "Mac's algorithm, id, and cache"
      );
      const bytes = (value: unknown): Uint8Array | undefined =>
        value === undefined ? undefined : deps.bufferBytes(value).slice();
      check(digest === undefined || typeof digest === "string", "Mac's digest");
      check(cipher === undefined || typeof cipher === "string", "Mac's cipher");
      check(outputLength === undefined || isUint32(outputLength), "Mac's outputLength");
      const options: MacOptions = {
        name,
        // ByteSource::FromSecretKeyBytes: a KeyObjectHandle's secret or a buffer source's bytes.
        key: deps.isBufferSource(key) ? deps.bufferBytes(key).slice() : deps.secretOf(key).slice(),
        digest,
        cipher,
        iv: bytes(iv),
        customization: bytes(customization),
        salt: bytes(salt),
        outputLength
      };
      this.#state = hasNative ? nativeState(options, cacheId, cache) : fallbackState(options, cacheId, cache);
    }

    /** Mac::MacUpdate: false (after throwing OpenSSL's error, when it queued one) once the context is gone. */
    update(data: unknown, encoding: unknown): boolean {
      const state = this.#state;
      if (state === undefined) return false;
      const input = deps.inputBytes(data, encoding);
      if (input.byteLength === 0) return true;
      let updated = false;
      try {
        updated = state.update(input);
      } finally {
        if (!updated) this.#reset();
      }
      return updated;
    }

    /** Mac::MacFinal: the MAC in the encoding asked for (a Buffer by default); the context is reset after. */
    final(...args: unknown[]): Uint8Array | string {
      const state = this.#state;
      if (state === undefined) throw codedError(Error, "ERR_CRYPTO_OPERATION_FAILED", "MAC context is not initialized");
      let result: Uint8Array;
      try {
        result = state.final();
      } finally {
        this.#reset();
      }
      return deps.encode(result, args.length >= 1 ? args[0] : undefined);
    }

    #reset(): void {
      this.#state?.free();
      this.#state = undefined;
    }
  }

  return {
    Mac,
    /** Mac::GetMacs: GetSupportedMacAlgorithms. */
    getMacs: (): string[] => {
      if (!hasNative) {
        for (const mac of DEFAULT_MACS) fallbackLookup(mac.names[0] ?? "");
        return [...MAC_NAMES];
      }
      wasm.oc_mac_names?.();
      return namesFrom();
    },
    /** Mac::GetCachedAliases: a null-prototype object of every alias the MacCache holds, to its id. */
    getCachedMacAliases: (): Record<string, number> => {
      const aliases = Object.create(null) as Record<string, number>;
      if (!hasNative) {
        for (const [alias, id] of fallbackAliases) aliases[alias] = id;
        return aliases;
      }
      wasm.oc_mac_cached_aliases?.();
      const parts = namesFrom();
      for (let i = 0; i + 1 < parts.length; i += 2) aliases[parts[i] ?? ""] = Number(parts[i + 1]);
      return aliases;
    }
  };
}
