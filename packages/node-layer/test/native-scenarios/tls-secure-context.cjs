"use strict";
// SecureContext: options, errors, ciphers, and the root store.
const tls = require("tls");
// Engines cannot load in wasm (no dlopen), so only that they fail is compared.
for (const opts of [{ privateKeyEngine: "foo", privateKeyIdentifier: "k" }, { clientCertEngine: "bar" }]) {
  try {
    tls.createSecureContext(opts);
    console.log("ok");
  } catch (e) {
    console.log(e.name, e.code);
  }
}
const c = tls.createSecureContext().context;
console.log(
  typeof c.setEngineKey,
  typeof c.setClientCertEngine,
  Object.getOwnPropertyNames(Object.getPrototypeOf(c)).sort().join(",")
);
console.log(JSON.stringify(c.getTicketKeys().length), c.getMinProto(), c.getMaxProto());
try {
  c.setCiphers("nope");
} catch (e) {
  console.log(e.code, e.message, e.library, e.reason);
}
try {
  c.setCipherSuites("nope");
} catch (e) {
  console.log(e.code, e.message);
}
try {
  c.setECDHCurve("nope");
} catch (e) {
  console.log(e.code, e.message);
}
try {
  c.setSigalgs("nope");
} catch (e) {
  console.log(e.code, e.message);
}
// ERR_print_errors' text starts with a thread id, which differs from run to run.
try {
  c.setSessionIdContext("x".repeat(40));
} catch (e) {
  console.log(e.name, e.message.replace(/^[0-9A-F]+:/, ""));
}
try {
  c.addCRL("nope");
} catch (e) {
  console.log(e.code, e.message);
}
try {
  c.loadPKCS12(Buffer.from("nope"));
} catch (e) {
  console.log(e.name, e.code, e.message);
}
try {
  c.loadPKCS12(require("fs").readFileSync("keys/agent1.pfx".replace(".pfx", "-cert.pem")));
} catch (e) {
  console.log(e.name, e.code, e.message);
}
try {
  tls.createSecureContext({
    key: require("fs").readFileSync("keys/rsa_private_encrypted.pem"),
    cert: require("fs").readFileSync("keys/agent1-cert.pem")
  });
} catch (e) {
  console.log(e.code, e.message);
}
try {
  tls.createSecureContext({ key: require("fs").readFileSync("keys/rsa_private_encrypted.pem"), passphrase: "wrong" });
} catch (e) {
  console.log(e.code, e.message);
}
try {
  tls.createSecureContext({
    key: require("fs").readFileSync("keys/rsa_private_encrypted.pem"),
    passphrase: "password"
  });
  console.log("encrypted key ok");
} catch (e) {
  console.log(e.code, e.message);
}
try {
  tls.createSecureContext({
    key: require("fs").readFileSync("keys/agent1-key.pem"),
    cert: require("fs").readFileSync("keys/agent2-cert.pem")
  });
} catch (e) {
  console.log(e.code, e.message);
}
try {
  tls.createSecureContext({ dhparam: require("fs").readFileSync("keys/dh1024.pem") });
  console.log("dh1024 ok");
} catch (e) {
  console.log(e.code, e.message);
}
try {
  tls.createSecureContext({ dhparam: require("fs").readFileSync("keys/dh512.pem") });
} catch (e) {
  console.log(e.code, e.message);
}
try {
  tls.createSecureContext({ secureProtocol: "SSLv3_method" });
} catch (e) {
  console.log(e.code, e.message);
}
try {
  tls.createSecureContext({ secureProtocol: "nope" });
} catch (e) {
  console.log(e.code, e.message);
}
console.log(tls.getCiphers().join(","));
console.log(
  tls.rootCertificates.length,
  require("crypto").createHash("sha256").update(tls.rootCertificates.join("")).digest("hex")
);
console.log(JSON.stringify(tls.getCACertificates("extra")), tls.getCACertificates("default").length);
tls.setDefaultCACertificates([
  require("fs").readFileSync("keys/ca1-cert.pem", "utf8"),
  require("fs").readFileSync("keys/ca2-cert.pem", "utf8"),
  require("fs").readFileSync("keys/ca1-cert.pem", "utf8")
]);
console.log(tls.getCACertificates("default").length);
