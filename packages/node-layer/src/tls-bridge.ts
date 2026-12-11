/**
 * The first bytes of a connection tls_wrap bridges: NUL, `TLS `, the server name, then LF. The
 * host's fetch relay reads it to know the guest asked for TLS and to which name; NUL cannot start
 * an HTTP request, so a plaintext connection is never mistaken for one.
 */
export const TLS_BRIDGE_PREAMBLE = "\0TLS ";

/** Issuer of the certificate a bridged connection reports: it names the bridge, not a CA. */
export const TLS_BRIDGE_ISSUER = "nuriteo browser fetch bridge (no certificate: the browser verified the server)";
