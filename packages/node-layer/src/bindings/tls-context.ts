// internalBinding('crypto')'s TLS members: SecureContext and the root store of
// src/crypto/crypto_context.cc, and getSSLCiphers, over native/tls.cc's SSL_CTX. A context serves
// both kinds of connection tls_wrap makes (tls-wrap.ts): real TLS inside the kernel, and the
// browser fetch bridge for hosts outside it, which ignores the context's trust store.
import { runInFrame } from "../async-context.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import type { BindingObject } from "../registry.ts";
import { codedError } from "./errors.ts";
import type { Allocator } from "./openssl.ts";
import type { TlsShared } from "./tls-native.ts";

export type TlsContextDeps = {
  readonly bufferBytes: (value: unknown) => Uint8Array;
  readonly toBuffer: (bytes: Uint8Array) => Uint8Array;
};

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`crypto binding: ${what}`);
}

const encoder = new TextEncoder();
const latin1 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.byteLength; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return text;
};
const isInt32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;

/** src/crypto/crypto_context.h's ticket key indices, which SecureContext carries as constants. */
/** TLS1_3_VERSION. */
const TLS1_3_VERSION = 0x304;

const TICKET_KEY = {
  kTicketKeyReturnIndex: 0,
  kTicketKeyHMACIndex: 1,
  kTicketKeyAESIndex: 2,
  kTicketKeyNameIndex: 3,
  kTicketKeyIVIndex: 4
} as const;

export function tlsContextMembers(rt: Runtime, tls: TlsShared, deps: TlsContextDeps): BindingObject {
  const { openssl } = tls;
  const native = openssl.native;
  /** Whether node-native.wasm has an export (the ones Node 26's certificate compression needs are newer). */
  const hasExport = (name: string): boolean =>
    typeof (native.exports as unknown as Record<string, unknown>)[name] === "function";
  const finalizer = new FinalizationRegistry<number>((pointer) => openssl.call("oc_sc_free", pointer));

  /** ByteSource::FromStringOrBuffer for LoadBIO: undefined for a value LoadBIO does not load. */
  const loadable = (value: unknown): Uint8Array | undefined =>
    typeof value === "string" ? encoder.encode(value) : ArrayBuffer.isView(value) ? deps.bufferBytes(value) : undefined;

  const option = (name: string): unknown => rt.config.options.get(name);
  /** Reads a guest file the way Node reads NODE_EXTRA_CA_CERTS and the OpenSSL store: through the guest's fs. */
  const readGuestFile = (file: string): Uint8Array => {
    const fs = requireBuiltin(rt, "fs") as { readFileSync: (path: string) => Uint8Array };
    return fs.readFileSync(file);
  };
  const stderr = (text: string): void => {
    const process = Reflect.get(globalThis, "process") as { stderr?: { write?: (text: string) => void } } | undefined;
    process?.stderr?.write?.(text);
  };

  /**
   * GetOpenSSLSystemCertificates' files: OpenSSL's default file (SSL_CERT_FILE, else OPENSSLDIR's
   * cert.pem) and the regular files of its default directory (SSL_CERT_DIR, else certs/).
   */
  const systemFiles = (): string[] => {
    const env = rt.config.env;
    const files = [env["SSL_CERT_FILE"] ?? "/etc/ssl/cert.pem"];
    const dir = env["SSL_CERT_DIR"] ?? "/etc/ssl/certs";
    const fs = requireBuiltin(rt, "fs") as {
      readdirSync: (path: string) => string[];
      statSync: (path: string) => { isFile(): boolean };
    };
    try {
      for (const name of fs.readdirSync(dir)) {
        const file = `${dir}/${name}`;
        try {
          if (fs.statSync(file).isFile()) files.push(file);
        } catch {
          // An entry that cannot be stat'ed is skipped, as uv_fs_stat's failure is.
        }
      }
    } catch {
      // Node prints that it cannot open the directory; a guest without one has nothing to add.
    }
    return files;
  };

  /** Certificates from a PEM file as LoadCertsFromFile reads them; the OpenSSL error, or 0. */
  const addPemFile = (file: string): number => {
    let bytes: Uint8Array;
    try {
      bytes = readGuestFile(file);
    } catch {
      // BIO_new_file's failure: "system library" error 0x80000002 (No such file or directory).
      return 0x80000002;
    }
    return openssl.scoped((a) => openssl.call("oc_root_add_pem", a.bytes(bytes), bytes.byteLength)) >>> 0;
  };

  let rootSourcesReady = false;
  /**
   * NewRootCertStore's sources, once per process: the bundled store unless --use-openssl-ca, the
   * OpenSSL default paths under it, the system store with --use-system-ca (on Linux that is the
   * same OpenSSL paths), and NODE_EXTRA_CA_CERTS. The guest's files are read through its fs.
   */
  const ensureRootSources = (): void => {
    if (rootSourcesReady) return;
    rootSourcesReady = true;
    const opensslStore = option("--use-openssl-ca") === true && option("--use-bundled-ca") !== true;
    const systemStore = option("--use-system-ca") === true;
    openssl.call("oc_root_reset", opensslStore ? 0 : 1);
    if (opensslStore || systemStore) for (const file of systemFiles()) addPemFile(file);
    const extra = rt.config.env["NODE_EXTRA_CA_CERTS"];
    if (extra !== undefined && extra !== "") {
      const err = addPemFile(extra);
      if (err !== 0) {
        const text = latin1(
          openssl.scoped(() => {
            openssl.call("oc_error_string", err);
            return openssl.takeOut();
          })
        );
        stderr(`Warning: Ignoring extra certs from \`${extra}\`, load failed: ${text}\n`);
      }
    }
  };

  /** PEM strings of the certificates in `pem` (X509sToArrayOfStrings over LoadCertsFromBIO). */
  const pemList = (sources: readonly string[]): string[] => {
    const out: string[] = [];
    for (const source of sources) {
      const bytes = encoder.encode(source);
      if (openssl.scoped((a) => openssl.call("oc_pem_certs", a.bytes(bytes), bytes.byteLength)) === 0) openssl.fail();
      out.push(...derList(openssl.takeOut()).map(derToPem));
    }
    return out;
  };
  const derList = (bytes: Uint8Array): Uint8Array[] => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const list: Uint8Array[] = [];
    for (let at = 0; at + 4 <= bytes.byteLength;) {
      const size = view.getUint32(at, true);
      list.push(bytes.slice(at + 4, at + 4 + size));
      at += 4 + size;
    }
    return list;
  };
  const derToPem = (der: Uint8Array): string => {
    if (openssl.scoped((a) => openssl.call("oc_der_to_pem", a.bytes(der), der.byteLength)) === 0)
      throw nodeOperationFailed("X509 to PEM conversion");
    return latin1(openssl.takeOut());
  };
  const nodeOperationFailed = (message: string): Error => codedError(Error, "ERR_CRYPTO_OPERATION_FAILED", message);

  let systemCertificates: string[] | undefined;
  let extraCertificates: string[] | undefined;
  let userCertificates = false;

  /** Calls `name` with `bytes` as (pointer, length) and, after it, any number arguments. */
  const withBytes = (a: Allocator, bytes: Uint8Array): [number, number] => [a.bytes(bytes), bytes.byteLength];

  class SecureContext {
    static readonly kTicketKeyReturnIndex = TICKET_KEY.kTicketKeyReturnIndex;
    static readonly kTicketKeyHMACIndex = TICKET_KEY.kTicketKeyHMACIndex;
    static readonly kTicketKeyAESIndex = TICKET_KEY.kTicketKeyAESIndex;
    static readonly kTicketKeyNameIndex = TICKET_KEY.kTicketKeyNameIndex;
    static readonly kTicketKeyIVIndex = TICKET_KEY.kTicketKeyIVIndex;

    readonly #pointer: number;
    /**
     * addRootCerts, deferred until a connection or a store change needs it: building the store parses
     * every bundled certificate, which a context for the fetch bridge never uses.
     */
    #rootsPending = false;

    constructor() {
      const callbacks = {
        ticketKey: (name: number, iv: number, enc: boolean, hmacOut: number, aesOut: number): number =>
          this.#ticketKey(name, iv, enc, hmacOut, aesOut)
      };
      this.#pointer = openssl.call("oc_sc_new", tls.registerContext(callbacks));
      // The callbacks object lives as long as the context (registerContext keeps a weak reference).
      Object.defineProperty(this, "__tlsCallbacks", { value: callbacks });
      finalizer.register(this, this.#pointer);
      tls.contexts.set(this, { pointer: this.#pointer, prepare: () => this.#flushRoots() });
    }

    #flushRoots(): void {
      if (!this.#rootsPending) return;
      this.#rootsPending = false;
      ensureRootSources();
      openssl.call("oc_sc_add_root_certs", this.#pointer);
    }

    #ticketKey(name: number, iv: number, enc: boolean, hmacOut: number, aesOut: number): number {
      const callback = Reflect.get(this, "onticketkeycallback");
      if (typeof callback !== "function") return -1;
      const args = [native.view(name, 16).slice(), native.view(iv, 16).slice(), enc].map((value) =>
        value instanceof Uint8Array ? deps.toBuffer(value) : value
      );
      // MakeCallback with no async context of its own: the root frame.
      const result: unknown = runInFrame(undefined, () => Reflect.apply(callback, this, args));
      if (!Array.isArray(result)) return -1;
      const r = result[TICKET_KEY.kTicketKeyReturnIndex];
      if (!isInt32(r)) return -1;
      if (r < 0) return r;
      const hmac: unknown = result[TICKET_KEY.kTicketKeyHMACIndex];
      const aes: unknown = result[TICKET_KEY.kTicketKeyAESIndex];
      if (!ArrayBuffer.isView(hmac) || !ArrayBuffer.isView(aes) || aes.byteLength !== 16) return -1;
      if (enc) {
        const nameValue: unknown = result[TICKET_KEY.kTicketKeyNameIndex];
        const ivValue: unknown = result[TICKET_KEY.kTicketKeyIVIndex];
        if (
          !ArrayBuffer.isView(nameValue) ||
          !ArrayBuffer.isView(ivValue) ||
          nameValue.byteLength !== 16 ||
          ivValue.byteLength !== 16
        )
          return -1;
        native.view(name, 16).set(deps.bufferBytes(nameValue));
        native.view(iv, 16).set(deps.bufferBytes(ivValue));
      }
      native.view(hmacOut, 16).set(deps.bufferBytes(hmac).subarray(0, 16));
      native.view(aesOut, 16).set(deps.bufferBytes(aes));
      return r;
    }

    init(secureProtocol: unknown, minVersion: unknown, maxVersion: unknown): void {
      check(isInt32(minVersion) && isInt32(maxVersion), "init takes int32 versions");
      const ok = openssl.scoped((a) =>
        openssl.call(
          "oc_sc_init",
          this.#pointer,
          typeof secureProtocol === "string" ? a.string(secureProtocol) : 0,
          minVersion,
          maxVersion
        )
      );
      if (ok === 0) openssl.fail();
    }

    setKey(key: unknown, passphrase?: unknown): void {
      check(arguments.length >= 1, "setKey needs a key");
      const bytes = loadable(key);
      if (bytes === undefined) return;
      const pass = typeof passphrase === "string" ? encoder.encode(passphrase) : undefined;
      const ok = openssl.scoped((a) =>
        openssl.call(
          "oc_sc_set_key",
          this.#pointer,
          ...withBytes(a, bytes),
          pass === undefined ? 0 : a.bytes(pass),
          pass === undefined ? -1 : pass.byteLength
        )
      );
      if (ok === 0) openssl.fail();
    }

    setCert(cert: unknown): void {
      check(arguments.length >= 1, "setCert needs a certificate");
      const bytes = loadable(cert);
      if (bytes === undefined) return;
      if (openssl.scoped((a) => openssl.call("oc_sc_set_cert", this.#pointer, ...withBytes(a, bytes))) === 0)
        openssl.fail();
    }

    addCACert(cert: unknown): void {
      check(arguments.length >= 1, "addCACert needs a certificate");
      this.#flushRoots();
      const bytes = loadable(cert);
      if (bytes === undefined) return;
      openssl.scoped((a) => openssl.call("oc_sc_add_ca", this.#pointer, ...withBytes(a, bytes)));
    }

    /**
     * UseOwnCA: an explicit empty `ca` list, so the context's trust store is its own (empty) one and
     * not the default context's. This context never fell back (roots come only from addRootCerts);
     * the native mark (has_own_ca_, read by UseSecureContext for SNI contexts) is set when present.
     */
    useOwnCA(): void {
      if (hasExport("oc_sc_use_own_ca")) openssl.call("oc_sc_use_own_ca", this.#pointer);
    }

    setAllowPartialTrustChain(): void {
      this.#flushRoots();
      openssl.call("oc_sc_allow_partial_trust_chain", this.#pointer);
    }

    addCRL(crl: unknown): void {
      check(arguments.length >= 1, "addCRL needs a CRL");
      this.#flushRoots();
      const bytes = loadable(crl);
      if (bytes === undefined) return;
      if (openssl.scoped((a) => openssl.call("oc_sc_add_crl", this.#pointer, ...withBytes(a, bytes))) === 0)
        openssl.fail();
    }

    addRootCerts(): void {
      this.#rootsPending = true;
    }

    #ciphers(which: number, text: unknown, what: string): void {
      check(typeof text === "string", `${what} takes a string`);
      if (openssl.scoped((a) => openssl.call("oc_sc_set_ciphers", this.#pointer, which, a.string(text))) === 0)
        openssl.fail();
    }

    setCipherSuites(ciphers: unknown): void {
      this.#ciphers(0, ciphers, "setCipherSuites");
    }

    setCiphers(ciphers: unknown): void {
      this.#ciphers(1, ciphers, "setCiphers");
    }

    setSigalgs(sigalgs: unknown): void {
      this.#ciphers(2, sigalgs, "setSigalgs");
    }

    setECDHCurve(curve: unknown): void {
      check(typeof curve === "string", "setECDHCurve takes a string");
      if (openssl.scoped((a) => openssl.call("oc_sc_set_ecdh_curve", this.#pointer, a.string(curve))) === 0)
        openssl.fail();
    }

    setDHParam(dh: unknown): string | undefined {
      check(arguments.length >= 1, "setDHParam needs a parameter");
      let result: number;
      if (dh === true) {
        result = openssl.call("oc_sc_set_dh_param", this.#pointer, 1, 0, 0);
      } else {
        const bytes = loadable(dh);
        if (bytes === undefined) return undefined;
        result = openssl.scoped((a) => openssl.call("oc_sc_set_dh_param", this.#pointer, 0, ...withBytes(a, bytes)));
      }
      if (result === 0) openssl.fail();
      return result === 2 ? "DH parameter is less than 2048 bits" : undefined;
    }

    setMinProto(version: unknown): void {
      check(isInt32(version), "setMinProto takes an int32");
      openssl.call("oc_sc_set_proto", this.#pointer, 0, version);
    }

    setMaxProto(version: unknown): void {
      check(isInt32(version), "setMaxProto takes an int32");
      openssl.call("oc_sc_set_proto", this.#pointer, 1, version);
    }

    getMinProto(): number {
      return openssl.call("oc_sc_get_proto", this.#pointer, 0) >>> 0;
    }

    getMaxProto(): number {
      return openssl.call("oc_sc_get_proto", this.#pointer, 1) >>> 0;
    }

    setOptions(options: unknown): void {
      check(typeof options === "number", "setOptions takes a number");
      openssl.call("oc_sc_set_options", this.#pointer, Math.trunc(options));
    }

    setSessionIdContext(context: unknown): void {
      check(typeof context === "string", "setSessionIdContext takes a string");
      const bytes = encoder.encode(context);
      if (
        openssl.scoped((a) => openssl.call("oc_sc_set_session_id_context", this.#pointer, ...withBytes(a, bytes))) === 1
      )
        return;
      throw new TypeError(latin1(openssl.takeOut()));
    }

    setSessionTimeout(timeout: unknown): void {
      check(isInt32(timeout) && timeout >= 0, "setSessionTimeout takes a non-negative int32");
      openssl.call("oc_sc_set_session_timeout", this.#pointer, timeout);
    }

    close(): void {
      openssl.call("oc_sc_close", this.#pointer);
    }

    /**
     * SetCertificateCompression: `packed` is the count, then up to three TLSEXT_comp_cert_* ids (zlib 1,
     * brotli 2, zstd 3) a byte each. Only for a context whose protocol range reaches TLS 1.3.
     */
    setCertificateCompression(packed: unknown): void {
      check(
        typeof packed === "number" && Number.isInteger(packed) && packed >= 0 && packed <= 0xffffffff,
        "setCertificateCompression takes a uint32"
      );
      const maxProto = openssl.call("oc_sc_get_proto", this.#pointer, 1);
      if (maxProto !== 0 && maxProto < TLS1_3_VERSION) {
        throw codedError(
          TypeError,
          "ERR_INVALID_ARG_VALUE",
          "certificateCompression requires a TLS protocol range that includes TLSv1.3"
        );
      }
      if (!hasExport("oc_sc_set_cert_compression")) {
        throw codedError(
          Error,
          "ERR_CRYPTO_UNSUPPORTED_OPERATION",
          "Certificate compression is not supported by this OpenSSL build"
        );
      }
      if (openssl.call("oc_sc_set_cert_compression", this.#pointer, packed >>> 0) === 0) openssl.fail();
    }

    loadPKCS12(pfx?: unknown, passphrase?: unknown): void {
      if (arguments.length < 1)
        throw codedError(TypeError, "ERR_MISSING_ARGS", "PFX certificate argument is mandatory");
      // The CA certificates it holds go into the context's own copy of the root store.
      this.#flushRoots();
      const bytes = loadable(pfx);
      if (bytes === undefined) throw nodeOperationFailed("Unable to load PFX certificate");
      let pass: Uint8Array | undefined;
      if (arguments.length >= 2) {
        if (!ArrayBuffer.isView(passphrase)) throw new TypeError("Pass phrase must be a buffer");
        pass = deps.bufferBytes(passphrase);
      }
      const result = openssl.scoped((a) =>
        openssl.call(
          "oc_sc_load_pkcs12",
          this.#pointer,
          ...withBytes(a, bytes),
          pass === undefined ? 0 : a.bytes(pass),
          pass === undefined ? -1 : pass.byteLength
        )
      );
      if (result === 0) openssl.fail();
      if (result === -1) throw new Error(latin1(openssl.takeOut()));
    }

    setTicketKeys(keys: unknown): boolean {
      check(ArrayBuffer.isView(keys), "setTicketKeys takes an ArrayBufferView");
      const bytes = deps.bufferBytes(keys);
      check(bytes.byteLength === 48, "ticket keys are 48 bytes");
      openssl.scoped((a) => openssl.call("oc_sc_set_ticket_keys", this.#pointer, a.bytes(bytes)));
      return true;
    }

    enableTicketKeyCallback(): void {
      openssl.call("oc_sc_enable_ticket_key_callback", this.#pointer);
    }

    getTicketKeys(): Uint8Array {
      openssl.call("oc_sc_get_ticket_keys", this.#pointer);
      return deps.toBuffer(openssl.takeOut());
    }

    getCertificate(): Uint8Array | null {
      return openssl.call("oc_sc_get_certificate", this.#pointer, 1) === 0 ? null : deps.toBuffer(openssl.takeOut());
    }

    getIssuer(): Uint8Array | null {
      return openssl.call("oc_sc_get_certificate", this.#pointer, 0) === 0 ? null : deps.toBuffer(openssl.takeOut());
    }

    /**
     * Engines are compiled into Node's OpenSSL, and this build's OpenSSL has the engine API, but
     * not a single engine to load: there is no shared object loader in wasm (DSO_NONE), and the
     * built-in ones are hardware engines this build leaves out. ENGINE_by_id fails as it would for
     * an unknown engine, with the dynamic engine's load failure.
     */
    setEngineKey(keyName: unknown, engineId: unknown): void {
      check(arguments.length === 2, "setEngineKey takes two arguments");
      engineNotFound(String(engineId));
      void keyName;
    }

    setClientCertEngine(engineId: unknown): void {
      check(typeof engineId === "string", "setClientCertEngine takes a string");
      engineNotFound(engineId);
    }

    get _external(): never {
      throw codedError(
        Error,
        "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED",
        "SecureContext._external (a raw SSL_CTX pointer for addons) has no meaning in the node layer"
      );
    }
  }

  /** setEngineKey's failure for an engine OpenSSL cannot find (crypto_context.cc with an empty CryptoErrorList). */
  const engineNotFound = (id: string): never => {
    if (openssl.scoped((a) => openssl.call("oc_engine", a.string(id), -1)) === 1) {
      throw codedError(
        Error,
        "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED",
        `OpenSSL engine "${id}" exists, but engine keys are not implemented by the node layer`
      );
    }
    const stack = latin1(openssl.takeOut())
      .split("\0")
      .filter((line) => line !== "");
    if (stack.length === 0) throw new Error(`Engine "${id}" was not found`);
    const error = new Error(stack[stack.length - 1]);
    if (stack.length > 1) Object.assign(error, { opensslErrorStack: stack.slice(0, -1) });
    throw error;
  };

  return {
    SecureContext,
    /** GetCertificateCompressionAlgorithms: the TLSEXT_comp_cert_* methods this OpenSSL has, by name. */
    getCertificateCompressionAlgorithms(): string[] {
      if (!hasExport("oc_cert_comp_algorithms")) return [];
      const mask = openssl.call("oc_cert_comp_algorithms");
      return (["zlib", "brotli", "zstd"] as const).filter((_, i) => (mask & (1 << i)) !== 0);
    },
    getSSLCiphers(): string[] {
      if (openssl.call("oc_ssl_ciphers") === 0) openssl.fail();
      return latin1(openssl.takeOut()).split("\0").slice(0, -1);
    },
    getBundledRootCertificates(): string[] {
      const count = openssl.call("oc_root_cert_count");
      return Array.from({ length: count }, (_, i) => native.cString(openssl.call("oc_root_cert", i)));
    },
    getSystemCACertificates(): string[] {
      // Node on Linux reads OpenSSL's default file (SSL_CERT_FILE or /etc/ssl/cert.pem) and
      // directory (SSL_CERT_DIR or /etc/ssl/certs); here they are the guest's files.
      if (systemCertificates !== undefined) return [...systemCertificates];
      const pems: string[] = [];
      for (const file of systemFiles()) {
        try {
          pems.push(...pemList([latin1(readGuestFile(file))]));
        } catch {
          // A missing or unreadable file adds nothing, as LoadCertsFromFile's error is ignored.
        }
      }
      systemCertificates = pems;
      return [...pems];
    },
    getExtraCACertificates(): string[] {
      const file = rt.config.env["NODE_EXTRA_CA_CERTS"];
      if (file === undefined || file === "") return [];
      if (extraCertificates !== undefined) return [...extraCertificates];
      try {
        extraCertificates = pemList([latin1(readGuestFile(file))]);
      } catch {
        extraCertificates = [];
      }
      return [...extraCertificates];
    },
    resetRootCertStore(certs: unknown): void {
      check(Array.isArray(certs), "resetRootCertStore takes an array");
      rootSourcesReady = true;
      userCertificates = true;
      if (certs.length === 0) {
        openssl.call("oc_root_reset", 0);
        return;
      }
      const ders: Uint8Array[] = [];
      for (const cert of certs) {
        const bytes = loadable(cert);
        if (bytes === undefined)
          throw codedError(Error, "ERR_CRYPTO_OPERATION_FAILED", "Failed to load certificate data");
        if (openssl.scoped((a) => openssl.call("oc_pem_certs", ...withBytes(a, bytes))) === 0) openssl.fail();
        ders.push(...derList(openssl.takeOut()));
      }
      if (ders.length === 0) throw nodeOperationFailed("No valid certificates found in the provided array");
      const joined = new Uint8Array(ders.reduce((sum, der) => sum + 4 + der.byteLength, 0));
      const view = new DataView(joined.buffer);
      let at = 0;
      for (const der of ders) {
        view.setUint32(at, der.byteLength, true);
        joined.set(der, at + 4);
        at += 4 + der.byteLength;
      }
      openssl.scoped((a) => openssl.call("oc_root_set_der", ...withBytes(a, joined)));
    },
    getUserRootCertificates(): string[] {
      check(userCertificates, "getUserRootCertificates before resetRootCertStore");
      openssl.call("oc_root_sources_pem");
      return latin1(openssl.takeOut()).split("\0").slice(0, -1);
    },
    // Node loads the root certificates on another thread; here they load when a connection first needs them.
    startLoadingCertificatesOffThread: (): void => {}
  };
}
