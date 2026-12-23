// Scenarios for the bindings backed by node-native.wasm (zlib, digests, HMAC, random, X.509, TLS), and
// WebCrypto's AES on both sides of the size from which it runs in the engine's SubtleCrypto.
// Each program lives in native-scenarios/ as plain JavaScript and is compared with host Node like
// the rest. The X.509 and TLS programs read Node's own test certificates from keys/.
import fs from "node:fs";

import type { Scenario } from "./scenarios.ts";

const program = (name: string): Readonly<Record<string, string>> => ({
  "main.js": fs.readFileSync(new URL(`./native-scenarios/${name}.cjs`, import.meta.url), "utf8")
});

/** test/fixtures/keys's text certificates and keys, as `keys/<name>`. */
const keysDir = new URL("../third_party/node/test/fixtures/keys/", import.meta.url);
const keys = (): Readonly<Record<string, string>> =>
  Object.fromEntries(
    fs
      .readdirSync(keysDir)
      .filter((name) => /\.(pem|crt)$/.test(name))
      .map((name) => [`keys/${name}`, fs.readFileSync(new URL(name, keysDir), "utf8")])
  );

export const NATIVE_SCENARIOS: readonly Scenario[] = [
  ...[
    "zlib-formats",
    "zlib-streams",
    "zlib-errors",
    "crypto-hash",
    "crypto-random",
    "large-inputs",
    "crypto-openssl-options",
    "crypto-webcrypto-aes"
  ].map((name) => ({ name, main: "main.js", files: program(name) })),
  // Every X509Certificate accessor and check over every fixture certificate; TLS servers and clients
  // inside the kernel (loopback, a second process, a Unix socket), with ALPN, SNI, sessions,
  // client certificates, and verification failures.
  ...["crypto-x509", "tls-loopback", "tls-https-alpn-sni", "tls-secure-context", "tls-http2"].map((name) => ({
    name,
    main: "main.js",
    files: { ...program(name), ...keys() }
  }))
];
