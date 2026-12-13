/**
 * The first bytes of a connection tls_wrap bridges: NUL, `TLS `, the server name, then LF. The
 * host's fetch relay reads it to know the guest asked for TLS and to which name; NUL cannot start
 * an HTTP request, so a plaintext connection is never mistaken for one.
 */
export const TLS_BRIDGE_PREAMBLE = "\0TLS ";

/** Issuer of the certificate a bridged connection reports: it names the bridge, not a CA. */
export const TLS_BRIDGE_ISSUER = "nuriteo browser fetch bridge (no certificate: the browser verified the server)";

/**
 * Which TLS a connection gets, decided in this one place from the peer the kernel connected it to.
 * The kernel keeps loopback (127.0.0.0/8, ::1, and their IPv4-mapped forms) and Unix sockets inside
 * itself and sends every other address to the host's relay (crates/system-core's is_loopback). So:
 * - a peer inside the kernel (`address` loopback, or undefined for a Unix socket) gets real TLS:
 *   both ends are guests, and OpenSSL in node-native.wasm does the handshake over the kernel socket;
 * - any other peer gets the fetch bridge: the bytes leave through the relay and its policy, and the
 *   browser's fetch does TLS to the real server, since a page has no raw sockets.
 * Servers are always real: a guest can listen only on loopback or a Unix socket.
 */
export function tlsModeFor(address: string | undefined): "real" | "bridge" {
  if (address === undefined) return "real";
  const v4 = /^(?:::ffff:)?(\d+)\.\d+\.\d+\.\d+$/i.exec(address);
  if (v4 !== null) return v4[1] === "127" ? "real" : "bridge";
  return address === "::1" || address === "0:0:0:0:0:0:0:1" ? "real" : "bridge";
}
