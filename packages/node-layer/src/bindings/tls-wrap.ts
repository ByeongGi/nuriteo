// tls_wrap as a bridge to the browser's TLS (design 9.1). A browser cannot open a TLS socket, but its
// fetch speaks TLS and checks certificates. So a client TLSWrap does no TLS: it passes the guest's
// plaintext through its TCP handle, announced by TLS_BRIDGE_PREAMBLE, and the host's relay makes each
// HTTP/1.1 request with fetch. The handshake completes at once; the peer certificate names the
// server and says it is no certificate. Servers and client certificates need a TLS stack and fail.
import { isCallable } from "../builtins.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { TLS_BRIDGE_ISSUER, TLS_BRIDGE_PREAMBLE } from "../tls-bridge.ts";
import { codedError } from "./errors.ts";
import { STREAM_STATE, streamContext } from "./stream-handle.ts";
import type { StreamHandle, StreamRequest } from "./stream-handle.ts";
import { runInFrame } from "../async-context.ts";
import { AsyncWrap } from "./async-wrap.ts";

const NOT_BRIDGED = "ERR_NODE_LAYER_TLS_NOT_BRIDGED";
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;

type Parent = StreamHandle & Record<string, unknown>;

export function tlsWrapBinding(rt: Runtime): BindingObject {
  const { loop } = rt;
  let fastBuffer: (new (length: number) => Uint8Array) | undefined;
  const emptyBuffer = (): Uint8Array => {
    fastBuffer ??= Reflect.get(Object(requireBuiltin(rt, "internal/buffer")), "FastBuffer") as typeof fastBuffer;
    if (fastBuffer === undefined) throw new Error("internal/buffer has no FastBuffer");
    return new fastBuffer(0);
  };
  const later = (wrap: AsyncWrap, run: () => void): void => loop.post(() => loop.callback(wrap, run));
  const { state } = streamContext(rt);

  class TLSWrap extends AsyncWrap {
    onread: unknown = undefined;
    onerror: unknown = undefined;
    onhandshakestart: unknown = undefined;
    onhandshakedone: unknown = undefined;
    onocspresponse: unknown = undefined;
    onnewsession: unknown = undefined;
    onkeylog: unknown = undefined;
    reading = false;
    readonly isStreamBase = true;
    readonly #parent: Parent;
    #servername: string | undefined;
    #alpn: readonly string[] = [];
    #started = false;
    /** Writes the guest issued before `start`, sent after the preamble as TLS sends them after the handshake. */
    #held: (() => number)[] = [];

    constructor(parent: Parent) {
      super();
      this.#parent = parent;
      // The parent's reads are this stream's reads: the relay already removed the TLS.
      parent.onread = (buffer: unknown) => {
        const onread = this.onread;
        // The parent's callback scope carries the socket's frame; TLSWrap calls back in its own.
        if (isCallable(onread)) runInFrame(AsyncWrap.frameOf(this), () => Reflect.apply(onread, this, [buffer]));
      };
    }

    get fd(): number {
      return this.#parent.fd;
    }

    get bytesRead(): number {
      return this.#parent.bytesRead;
    }

    get bytesWritten(): number {
      return this.#parent.bytesWritten;
    }

    get writeQueueSize(): number {
      return this.#parent.writeQueueSize;
    }

    setServername(name: unknown): void {
      this.#servername = String(name);
    }

    getServername(): string | false {
      return this.#servername ?? false;
    }

    /** ALPN's wire format: length-prefixed protocol names. Only HTTP/1.1 crosses the bridge. */
    setALPNProtocols(protocols: unknown): void {
      const bytes = protocols instanceof Uint8Array ? protocols : new Uint8Array(0);
      const names: string[] = [];
      for (let at = 0; at < bytes.byteLength; at += 1 + (bytes[at] ?? 0)) names.push(String.fromCharCode(...bytes.subarray(at + 1, at + 1 + (bytes[at] ?? 0))));
      this.#alpn = names;
    }

    getALPNNegotiatedProtocol(): string | false {
      return this.#alpn.includes("http/1.1") ? "http/1.1" : false;
    }

    /** The handshake: announce the server to the relay, then report it done on a later turn. */
    start(): void {
      if (this.#started) return;
      this.#started = true;
      const peer: Record<string, unknown> = {};
      const named = this.#parent["getpeername"];
      if (isCallable(named)) Reflect.apply(named, this.#parent, [peer]);
      const address = typeof peer["address"] === "string" ? peer["address"] : "";
      if (LOOPBACK.test(address)) {
        later(this, () => this.#fail(codedError(Error, NOT_BRIDGED, `TLS to ${address} needs a TLS stack; the node layer bridges TLS only to hosts outside the kernel, through the browser's fetch`)));
        return;
      }
      this.#parent.writeLatin1String({}, `${TLS_BRIDGE_PREAMBLE}${this.#servername ?? ""}\n`);
      for (const write of this.#held.splice(0)) write();
      // A real handshake reads from the socket, which keeps the loop alive while the handle is ref'd.
      const holds = this.#parent.hasRef();
      if (holds) loop.ref(this);
      later(this, () => {
        if (holds) loop.unref(this);
        const done = this.onhandshakedone;
        if (isCallable(done)) Reflect.apply(done, this, []);
      });
    }

    #fail(error: Error): void {
      const onerror = this.onerror;
      if (isCallable(onerror)) Reflect.apply(onerror, this, [error]);
    }

    /**
     * A write before `start` waits for the preamble. It reports itself asynchronous, so it must
     * complete through `oncomplete` even if the parent then takes it at once.
     */
    #send(request: StreamRequest, write: () => number, completesAsync = false): number {
      if (this.#started) return write();
      state[STREAM_STATE.kBytesWritten] = 0;
      state[STREAM_STATE.kLastWriteWasAsync] = 1;
      this.#held.push(() => {
        const status = write();
        if (status === 0 && (completesAsync || state[STREAM_STATE.kLastWriteWasAsync] === 1)) return 0;
        later(this, () => {
          const oncomplete = request.oncomplete;
          if (isCallable(oncomplete)) Reflect.apply(oncomplete, request, [status, this, undefined]);
        });
        return status;
      });
      return 0;
    }

    readStart(): number {
      return this.#parent.readStart();
    }

    readStop(): number {
      return this.#parent.readStop();
    }

    useUserBuffer(buffer: ArrayBufferView): void {
      this.#parent.useUserBuffer(buffer);
    }

    writeBuffer(request: StreamRequest, data: ArrayBufferView): number {
      return this.#send(request, () => this.#parent.writeBuffer(request, data));
    }

    writev(request: StreamRequest, chunks: readonly unknown[], allBuffers: boolean): number {
      return this.#send(request, () => this.#parent.writev(request, chunks, allBuffers));
    }

    writeUtf8String(request: StreamRequest, value: string): number {
      return this.#send(request, () => this.#parent.writeUtf8String(request, value));
    }

    writeLatin1String(request: StreamRequest, value: string): number {
      return this.#send(request, () => this.#parent.writeLatin1String(request, value));
    }

    writeAsciiString(request: StreamRequest, value: string): number {
      return this.#send(request, () => this.#parent.writeAsciiString(request, value));
    }

    writeUcs2String(request: StreamRequest, value: string): number {
      return this.#send(request, () => this.#parent.writeUcs2String(request, value));
    }

    shutdown(request: StreamRequest): number {
      return this.#send(request, () => this.#parent.shutdown(request), true);
    }

    close(callback?: unknown): void {
      this.#parent.close(callback);
    }

    hasRef(): boolean {
      return this.#parent.hasRef();
    }

    getAsyncId(): number {
      return -1;
    }

    getProviderType(): number {
      return 0;
    }

    /** A certificate that names the server and says plainly that it is none: the browser checked the real one. */
    getPeerCertificate(detailed?: boolean): Record<string, unknown> {
      const peer: Record<string, unknown> = {};
      const named = this.#parent["getpeername"];
      if (isCallable(named)) Reflect.apply(named, this.#parent, [peer]);
      const names = [this.#servername === undefined ? undefined : `DNS:${this.#servername}`, typeof peer["address"] === "string" ? `IP Address:${peer["address"]}` : undefined].filter((name) => name !== undefined);
      const cert: Record<string, unknown> = {
        subject: { CN: this.#servername ?? String(peer["address"] ?? "") },
        issuer: { O: TLS_BRIDGE_ISSUER },
        subjectaltname: names.join(", "),
        ca: false,
        valid_from: "Jan  1 00:00:00 1970 GMT",
        valid_to: "Dec 31 23:59:59 9999 GMT",
        serialNumber: "00",
        fingerprint: "",
        fingerprint256: "",
        fingerprint512: "",
        raw: emptyBuffer()
      };
      // Detailed certificates carry their chain; this one is its own issuer, as a self-signed one is.
      if (detailed === true) cert["issuerCertificate"] = cert;
      return cert;
    }

    getCertificate(): null {
      return null;
    }

    getPeerX509Certificate(): undefined {
      return undefined;
    }

    getX509Certificate(): undefined {
      return undefined;
    }

    verifyError(): null {
      return null;
    }

    getProtocol(): string {
      return "TLSv1.3";
    }

    getCipher(): Record<string, string> {
      return { name: "BROWSER_FETCH_BRIDGE", standardName: "BROWSER_FETCH_BRIDGE", version: "TLSv1.3" };
    }

    getSession(): undefined {
      return undefined;
    }

    isSessionReused(): boolean {
      return false;
    }

    getTLSTicket(): undefined {
      return undefined;
    }

    getEphemeralKeyInfo(): Record<string, never> {
      return {};
    }

    getSharedSigalgs(): string[] {
      return [];
    }

    getFinished(): undefined {
      return undefined;
    }

    getPeerFinished(): undefined {
      return undefined;
    }

    exportKeyingMaterial(): never {
      throw codedError(Error, NOT_BRIDGED, "the fetch bridge has no TLS keys to export");
    }

    setKeyCert(): never {
      throw codedError(Error, NOT_BRIDGED, "client certificates need a TLS stack; the browser's fetch cannot present one");
    }

    renegotiate(): never {
      throw codedError(Error, NOT_BRIDGED, "the fetch bridge cannot renegotiate");
    }

    setMaxSendFragment(): number {
      return 1;
    }

    setVerifyMode(): void {}
    setSession(): void {}
    enableSessionCallbacks(): void {}
    enableKeylogCallback(): void {}
    enableTrace(): void {}
    enableCertCb(): void {}
    enableALPNCb(): void {}
    enablePskCallback(): void {}
    requestOCSP(): void {}
    setOCSPResponse(): void {}
    certCbDone(): void {}
    loadSession(): void {}
    endParser(): void {}
    destroySSL(): void {}
    writesIssuedByPrevListenerDone(): void {}
  }

  return {
    TLSWrap,
    HAVE_SSL_TRACE: 0,
    wrap(handle: unknown, _context: unknown, isServer: unknown): TLSWrap {
      if (isServer === true) throw codedError(Error, NOT_BRIDGED, "TLS servers need a TLS stack; the node layer only bridges TLS clients to the browser's fetch");
      if (typeof handle !== "object" || handle === null || !("isStreamBase" in handle)) throw new TypeError("tls_wrap.wrap() needs a stream handle");
      return new TLSWrap(handle as Parent);
    }
  };
}

/** TLS 1.3 and the TLS 1.2 suites Chrome offers; the browser, not this list, decides what is used. */
const BRIDGE_CIPHERS = [
  "TLS_AES_128_GCM_SHA256", "TLS_AES_256_GCM_SHA384", "TLS_CHACHA20_POLY1305_SHA256",
  "ECDHE-ECDSA-AES128-GCM-SHA256", "ECDHE-RSA-AES128-GCM-SHA256", "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384", "ECDHE-ECDSA-CHACHA20-POLY1305", "ECDHE-RSA-CHACHA20-POLY1305"
];

/**
 * The crypto binding's TLS members. A SecureContext keeps the guest's options for a TLS stack
 * that is not there: protocol bounds and cipher lists are accepted and do nothing, since the browser
 * negotiates. A private key or certificate fails at once, because the bridge cannot present one.
 */
export function tlsCryptoMembers(): BindingObject {
  const noIdentity = (): never => {
    throw codedError(Error, NOT_BRIDGED, "TLS keys and certificates need a TLS stack; the browser fetch bridge cannot present one");
  };

  class SecureContext {
    #minProto = 0;
    #maxProto = 0;
    init(_secureProtocol: unknown, minVersion: unknown, maxVersion: unknown): void {
      this.#minProto = Number(minVersion) || 0;
      this.#maxProto = Number(maxVersion) || 0;
    }
    getMinProto(): number {
      return this.#minProto;
    }
    getMaxProto(): number {
      return this.#maxProto;
    }
    setMinProto(version: unknown): void {
      this.#minProto = Number(version) || 0;
    }
    setMaxProto(version: unknown): void {
      this.#maxProto = Number(version) || 0;
    }
    getTicketKeys(): Uint8Array {
      return new Uint8Array(48);
    }
    setKey = noIdentity;
    setCert = noIdentity;
    loadPKCS12 = noIdentity;
    setEngineKey = noIdentity;
    setClientCertEngine = noIdentity;
    setOptions(): void {}
    setCiphers(): void {}
    setCipherSuites(): void {}
    setECDHCurve(): void {}
    setDHParam(): void {}
    setSigalgs(): void {}
    addRootCerts(): void {}
    addCACert(): void {}
    addCRL(): void {}
    setAllowPartialTrustChain(): void {}
    setSessionIdContext(): void {}
    setSessionTimeout(): void {}
    setTicketKeys(): void {}
    enableTicketKeyCallback(): void {}
    close(): void {}
    getCertificate(): null {
      return null;
    }
    getIssuer(): null {
      return null;
    }
  }

  return {
    SecureContext,
    getSSLCiphers: (): string[] => [...BRIDGE_CIPHERS],
    // The guest has no trust store: the browser's decides.
    getBundledRootCertificates: (): string[] => [],
    getExtraCACertificates: (): string[] => [],
    getSystemCACertificates: (): string[] => [],
    getUserRootCertificates: (): string[] => [],
    resetRootCertStore: (): void => {}
  };
}
