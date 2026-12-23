// TLS from the preview to a guest's own HTTPS server, over a KernelConnection, with the OpenSSL the
// guest itself uses (node-native.wasm, native/tls.cc).
//
// Why the certificate is not verified: the connection runs from this tab's service worker through
// the kernel worker to a guest socket, all inside the tab. No network carries it and nobody can sit
// between the two ends: a guest that could interpose could already rewrite the server's files. The
// server's certificate is the guest's own (self-signed, or mkcert-style from a CA the guest made),
// and nothing outside the guest could vouch for it, so there is no trust decision to make. This is
// the only place in the layer where verification is off; guest TLS clients keep Node's defaults,
// and connections that leave the kernel keep going through the relay and the browser's own TLS.
import type { KernelConnection } from "./connection.ts";
import { Native } from "../../../node-layer/src/native.ts";
import { OpenSSL } from "../../../node-layer/src/bindings/openssl.ts";

/** SSL_get_error's values that end a read without an error. */
const SSL_ERROR = { SSL: 1, WANT_READ: 2, SYSCALL: 5, ZERO_RETURN: 6 } as const;
const CHUNK = 16384;

export type TlsConnect = (connection: KernelConnection, servername: string) => Promise<KernelConnection>;

export class TlsHandshakeFailed extends Error {
  constructor(message: string) {
    super(`TLS to the guest failed: ${message}`);
    this.name = "TlsHandshakeFailed";
  }
}

/** A connector over one instance of node-native.wasm; `random` fills bytes from a CSPRNG. */
export function tlsClients(
  module: WebAssembly.Module,
  random: (into: Uint8Array<ArrayBuffer>) => void = (into) => crypto.getRandomValues(into)
): TlsConnect {
  const handshakes = new Map<number, () => void>();
  const native = new Native(
    module,
    {
      tls: {
        info: (id: number, _start: number, done: number): void => {
          if (done !== 0) handshakes.get(id)?.();
        },
        new_session: (): number => 0,
        cert_cb: (): number => 1,
        alpn_select: (): number => -1,
        keylog: (): void => {},
        sni: (): number => 3,
        ocsp: (): number => 1,
        psk: (): number => -1,
        ticket_key: (): number => -1
      }
    },
    (into) => {
      // Chunks of at most 64 KiB (getRandomValues' limit), into a buffer of our own.
      const bytes = new Uint8Array(into.byteLength);
      for (let at = 0; at < bytes.byteLength; at += 65536)
        random(bytes.subarray(at, Math.min(at + 65536, bytes.byteLength)));
      into.set(bytes);
    }
  );
  const openssl = new OpenSSL(native);
  const context = openssl.call("oc_sc_new", 0);
  if (openssl.scoped((a) => openssl.call("oc_sc_init", context, a.string("TLS_client_method"), 0, 0)) === 0)
    openssl.fail();
  let nextId = 1;

  return async (connection, servername) => {
    const id = nextId++;
    const ssl = openssl.call("oc_tls_new", context, 0, id);
    if (ssl === 0) openssl.fail();
    openssl.scoped((a) => openssl.call("oc_tls_set_servername", ssl, a.string(servername)));
    const alpn = new Uint8Array([8, ...new TextEncoder().encode("http/1.1")]);
    openssl.scoped((a) => openssl.call("oc_tls_set_alpn", ssl, a.bytes(alpn), alpn.byteLength));
    let freed = false;
    const free = (): void => {
      if (freed) return;
      freed = true;
      handshakes.delete(id);
      openssl.call("oc_tls_free", ssl);
    };

    const sslError = (): string => {
      openssl.call("oc_tls_error", ssl);
      const [message = ""] = new TextDecoder().decode(openssl.takeOut()).split("\0");
      return message.trim() || "the peer is not a TLS server";
    };
    /** Encrypted bytes OpenSSL produced, sent to the guest in order. */
    let sending: Promise<void> = Promise.resolve();
    const flush = (): void => {
      const pending = openssl.call("oc_tls_enc_out_pending", ssl);
      if (pending === 0) return;
      const bytes = openssl.scoped((a) => {
        const into = a.alloc(pending);
        const taken = openssl.call("oc_tls_enc_out_take", ssl, into, pending);
        return native.view(into, Math.max(taken, 0)).slice();
      });
      sending = sending.then(() => connection.write(bytes, true));
    };

    let handshaken = false;
    const handshake = Promise.withResolvers<void>();
    handshakes.set(id, () => {
      handshaken = true;
      handshake.resolve();
    });
    let plainController!: ReadableStreamDefaultController<Uint8Array>;
    let ended = false;
    const readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        plainController = controller;
      },
      cancel: () => connection.reset()
    });
    const fail = (error: Error): void => {
      handshake.reject(error);
      if (!ended) plainController.error(error);
      ended = true;
      connection.reset();
      free();
    };
    /** SSL_read until it wants more: plaintext out, handshake and alerts flushed. */
    const drain = (): void => {
      for (;;) {
        const result = openssl.scoped((a) => {
          const into = a.alloc(CHUNK);
          const read = openssl.call("oc_tls_read", ssl, into, CHUNK);
          return { read, bytes: read > 0 ? native.view(into, read).slice() : undefined };
        });
        flush();
        if (result.bytes !== undefined) {
          plainController.enqueue(result.bytes);
          continue;
        }
        const err = -result.read;
        if (err === SSL_ERROR.ZERO_RETURN) {
          if (!ended) plainController.close();
          ended = true;
          return;
        }
        if (err === SSL_ERROR.SSL || err === SSL_ERROR.SYSCALL) throw new TlsHandshakeFailed(sslError());
        return;
      }
    };
    void (async () => {
      const reader = connection.readable.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (freed) return;
          if (done) {
            if (!handshaken) throw new TlsHandshakeFailed("the guest closed the connection during the handshake");
            if (!ended) plainController.close();
            ended = true;
            return;
          }
          openssl.scoped((a) => openssl.call("oc_tls_enc_in", ssl, a.bytes(value), value.byteLength));
          drain();
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    })();
    drain();
    void connection.done.finally(free);
    await handshake.promise;

    return {
      local: connection.local,
      remote: connection.remote,
      readable,
      get ended(): boolean {
        return ended || connection.ended;
      },
      done: connection.done,
      async write(bytes: Uint8Array): Promise<void> {
        if (freed) throw new TlsHandshakeFailed("the connection is closed");
        const written = openssl.scoped((a) => openssl.call("oc_tls_write", ssl, a.bytes(bytes), bytes.byteLength));
        if (written <= 0) throw new TlsHandshakeFailed(sslError());
        flush();
        await sending;
      },
      end(): void {
        if (freed) return;
        openssl.call("oc_tls_shutdown", ssl);
        flush();
        void sending.then(() => connection.end());
      },
      reset(): void {
        connection.reset();
        free();
      }
    };
  };
}
