"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { X509Certificate } = crypto;

const show = (v) => {
  if (v instanceof Date) return `Date(${v.toISOString()})`;
  if (Buffer.isBuffer(v)) return `Buffer(${v.toString("hex").slice(0, 64)}...${v.length})`;
  if (v instanceof crypto.KeyObject)
    return `KeyObject(${v.type},${v.asymmetricKeyType},${v.export({ type: "spki", format: "der" }).toString("base64").slice(0, 80)})`;
  if (v && typeof v === "object")
    return JSON.stringify(v, (k, x) =>
      x && x.type === "Buffer" ? `buf:${Buffer.from(x.data).toString("hex").slice(0, 40)}` : x
    );
  return JSON.stringify(v);
};
const tryit = (f) => {
  try {
    return show(f());
  } catch (e) {
    return `THROW ${e.name} ${e.code} ${e.message}`;
  }
};

const dir = "keys";
const certs = [];
for (const name of fs.readdirSync(dir).sort()) {
  if (!/\.(pem|crt|der)$/.test(name)) continue;
  const data = fs.readFileSync(path.join(dir, name));
  let cert;
  try {
    cert = new X509Certificate(data);
  } catch (e) {
    console.log(name, "parse", e.name, e.code, e.message, JSON.stringify(e.opensslErrorStack), e.library, e.reason);
    continue;
  }
  certs.push([name, cert]);
  console.log("#", name);
  for (const prop of [
    "subject",
    "subjectAltName",
    "issuer",
    "infoAccess",
    "validFrom",
    "validTo",
    "validFromDate",
    "validToDate",
    "fingerprint",
    "fingerprint256",
    "fingerprint512",
    "keyUsage",
    "serialNumber",
    "signatureAlgorithm",
    "signatureAlgorithmOid",
    "ca",
    "raw",
    "publicKey"
  ]) {
    console.log(
      " ",
      prop,
      tryit(() => cert[prop])
    );
  }
  console.log(
    "  pem==",
    tryit(() => (cert.toString() === data.toString() ? "same" : cert.toString().length))
  );
  console.log(
    "  json",
    tryit(() => cert.toJSON().length)
  );
  console.log(
    "  legacy",
    tryit(() => {
      const o = cert.toLegacyObject();
      return Object.keys(o)
        .map((k) => `${k}=${show(o[k])}`)
        .join(" | ");
    })
  );
  for (const host of [
    "agent1",
    "localhost",
    "www.example.com",
    "example.com",
    "a.b.example.com",
    "*.example.com",
    "evil.com",
    "127.0.0.1",
    ""
  ]) {
    console.log(
      "  checkHost",
      host,
      tryit(() => cert.checkHost(host)),
      tryit(() => cert.checkHost(host, { subject: "always", wildcards: false })),
      tryit(() =>
        cert.checkHost(host, {
          subject: "never",
          partialWildcards: false,
          multiLabelWildcards: true,
          singleLabelSubdomains: true
        })
      )
    );
  }
  for (const email of ["ry@tinyclouds.org", "foo@example.com", "x", ""])
    console.log(
      "  checkEmail",
      email,
      tryit(() => cert.checkEmail(email)),
      tryit(() => cert.checkEmail(email, { subject: "always" }))
    );
  for (const ip of ["127.0.0.1", "::1", "1.2.3.4", "x", ""])
    console.log(
      "  checkIP",
      ip,
      tryit(() => cert.checkIP(ip))
    );
}
for (const [n1, c1] of certs) {
  const issued = certs.filter(([, c2]) => c1.checkIssued(c2)).map(([n]) => n);
  const verified = certs
    .filter(([, c2]) => {
      try {
        return c1.verify(c2.publicKey);
      } catch {
        return false;
      }
    })
    .map(([n]) => n);
  console.log(n1, "issuedBy", issued.join(","), "verifiedBy", verified.join(","));
}
for (const keyName of fs
  .readdirSync(dir)
  .filter((n) => /key\.pem$/.test(n))
  .sort()) {
  let key;
  try {
    key = crypto.createPrivateKey(fs.readFileSync(path.join(dir, keyName)));
  } catch (e) {
    console.log(keyName, "key", e.code);
    continue;
  }
  const matching = certs
    .filter(([, c]) => {
      try {
        return c.checkPrivateKey(key);
      } catch (e) {
        return `T:${e.code}`;
      }
    })
    .map(([n]) => n);
  console.log(keyName, "checkPrivateKey", matching.join(","));
}
console.log(tryit(() => new X509Certificate(Buffer.from("nope"))));
console.log(tryit(() => new X509Certificate("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n")));
console.log(
  tryit(() => new X509Certificate(fs.readFileSync("keys/agent1-cert.pem")).checkHost("x", { subject: "bad" }))
);
const der = new X509Certificate(fs.readFileSync("keys/agent1-cert.pem")).raw;
console.log("der", new X509Certificate(der).fingerprint256);
console.log(
  tryit(() =>
    new X509Certificate(fs.readFileSync("keys/agent1-cert.pem")).checkPrivateKey(
      crypto.createPublicKey(fs.readFileSync("keys/agent1-cert.pem"))
    )
  )
);
