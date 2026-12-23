// What internalBinding('crypto')'s SecureContext and internalBinding('tls_wrap')'s TLSWrap share in
// one process: native/tls.cc's SSL_CTX and SSL objects in the one node-native.wasm instance, and
// the `tls` imports through which OpenSSL's callbacks reach the TLSWrap or SecureContext they
// belong to (by the id each got when it was made).
import type { Native } from "../native.ts";
import type { Runtime } from "../runtime.ts";
import { OpenSSL } from "./openssl.ts";

/** A TLSWrap's halves of OpenSSL's callbacks (src/crypto/crypto_tls.cc's static callbacks). */
export type TlsCallbacks = {
  info(start: boolean, done: boolean): void;
  newSession(sessionId: Uint8Array, session: Uint8Array): void;
  certCb(): number;
  alpnSelect(protocols: Uint8Array): number;
  keylog(line: Uint8Array): void;
  sni(servername: string): number;
  ocsp(response: Uint8Array | null): number;
  psk(
    server: boolean,
    identityOrHint: string | null,
    maxPsk: number,
    maxIdentity: number,
    pskOut: number,
    identityOut: number
  ): number;
};

export type ContextCallbacks = {
  ticketKey(name: number, iv: number, enc: boolean, hmacOut: number, aesOut: number): number;
};

export type TlsShared = {
  readonly openssl: OpenSSL;
  /** SecureContext object to its native/tls.cc SecureCtx. */
  readonly contexts: WeakMap<object, { readonly pointer: number; readonly prepare: () => void }>;
  register(callbacks: TlsCallbacks): number;
  unregister(id: number): void;
  registerContext(callbacks: ContextCallbacks): number;
};

const shared = new WeakMap<Runtime, TlsShared>();

const latin1 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.byteLength; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return text;
};

/** The process's TLS state over `native`, made once. */
export function tlsShared(rt: Runtime, native: Native): TlsShared {
  let state = shared.get(rt);
  if (state !== undefined) return state;
  const openssl = new OpenSSL(native);
  const wraps = new Map<number, TlsCallbacks>();
  const contextCallbacks = new Map<number, WeakRef<ContextCallbacks>>();
  let nextId = 1;
  const wrap = (id: number): TlsCallbacks => {
    const found = wraps.get(id);
    if (found === undefined) throw new Error(`tls: OpenSSL called back for connection ${id}, which is gone`);
    return found;
  };
  const bytes = (pointer: number, length: number): Uint8Array => native.view(pointer, length).slice();
  // OpenSSL calls these in the middle of SSL_read, SSL_write, or SSL_do_handshake. What the guest
  // does inside them must leave OpenSSL's error queue as it was, as Node's MarkPopErrorOnReturn does.
  const nested = <T>(fn: () => T): T => openssl.nested(fn);
  native.provide({
    tls: {
      info: (id: number, start: number, done: number): void => nested(() => wrap(id).info(start !== 0, done !== 0)),
      new_session: (id: number, sessionId: number, idLength: number, session: number, length: number): number =>
        nested(() => {
          wrap(id).newSession(bytes(sessionId, idLength), bytes(session, length));
          return 0;
        }),
      cert_cb: (id: number): number => nested(() => wrap(id).certCb()),
      alpn_select: (id: number, input: number, length: number): number =>
        nested(() => wrap(id).alpnSelect(bytes(input, length))),
      keylog: (id: number, line: number, length: number): void => nested(() => wrap(id).keylog(bytes(line, length))),
      sni: (id: number, name: number, length: number): number =>
        nested(() => wrap(id).sni(latin1(bytes(name, length)))),
      ocsp: (id: number, response: number, length: number): number =>
        nested(() => wrap(id).ocsp(response === 0 || length < 0 ? null : bytes(response, length))),
      psk: (
        id: number,
        server: number,
        text: number,
        maxPsk: number,
        maxIdentity: number,
        pskOut: number,
        identityOut: number
      ): number =>
        nested(() =>
          wrap(id).psk(server !== 0, text === 0 ? null : native.cString(text), maxPsk, maxIdentity, pskOut, identityOut)
        ),
      ticket_key: (id: number, name: number, iv: number, enc: number, hmacOut: number, aesOut: number): number =>
        nested(
          () =>
            contextCallbacks
              .get(id)
              ?.deref()
              ?.ticketKey(name, iv, enc !== 0, hmacOut, aesOut) ?? -1
        )
    }
  });
  state = {
    openssl,
    contexts: new WeakMap(),
    register(callbacks) {
      const id = nextId++;
      wraps.set(id, callbacks);
      return id;
    },
    unregister(id) {
      wraps.delete(id);
    },
    registerContext(callbacks) {
      const id = nextId++;
      contextCallbacks.set(id, new WeakRef(callbacks));
      return id;
    }
  };
  shared.set(rt, state);
  return state;
}
