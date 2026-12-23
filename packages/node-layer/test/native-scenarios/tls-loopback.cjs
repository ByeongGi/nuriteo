"use strict";
// A TLS server and client in one process over loopback: handshake, data both ways, ALPN, SNI,
// peer certificates, cipher, protocol, session resumption, verification failures, close_notify.
const tls = require("tls");
const fs = require("fs");
const key = fs.readFileSync("keys/agent1-key.pem");
const cert = fs.readFileSync("keys/agent1-cert.pem");
const ca = fs.readFileSync("keys/ca1-cert.pem");

const log = (...a) => console.log(...a);
// The server's and the client's events interleave in no order Node guarantees: the server's are
// printed together, sorted, at exit.
const serverLines = [];
const slog = (...a) => serverLines.push(a.join(" "));
process.on("exit", () => serverLines.sort().forEach((line) => console.log(line)));
const pick = (c) =>
  c && {
    subject: c.subject,
    issuer: c.issuer,
    valid_from: c.valid_from,
    fingerprint256: c.fingerprint256,
    serialNumber: c.serialNumber,
    bits: c.bits,
    chainSelf: c.issuerCertificate === c,
    chainNext: c.issuerCertificate && c.issuerCertificate.subject && c.issuerCertificate.subject.CN
  };

function step1() {
  const server = tls.createServer({ key, cert, ALPNProtocols: ["h2", "http/1.1"] }, (s) => {
    slog("server secure", s.alpnProtocol, s.servername, s.getProtocol(), JSON.stringify(s.getCipher()));
    slog("server peer cert", JSON.stringify(s.getPeerCertificate()));
    s.setEncoding("utf8");
    s.on("data", (d) => {
      slog("server got", d);
      s.end("pong:" + d);
    });
    s.on("end", () => slog("server end"));
    s.on("close", () => slog("server close"));
  });
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    const c = tls.connect({ port, host: "127.0.0.1", ca, servername: "agent1", ALPNProtocols: ["h2"] }, () => {
      log(
        "client secure",
        c.authorized,
        c.authorizationError,
        c.alpnProtocol,
        c.getProtocol(),
        JSON.stringify(c.getCipher())
      );
      log("client eph", JSON.stringify(c.getEphemeralKeyInfo()));
      log("client peer", JSON.stringify(pick(c.getPeerCertificate(true))));
      const x = c.getPeerX509Certificate();
      log(
        "client x509",
        x.subject.replace(/\n/g, "|"),
        x.fingerprint256,
        x.issuerCertificate && x.issuerCertificate.subject.replace(/\n/g, "|"),
        String(c.getPeerX509Certificate()),
        JSON.stringify(pick(c.getPeerCertificate(true)))
      );
      log("client own cert", JSON.stringify(c.getCertificate()));
      log("finished lens", c.getFinished().length, c.getPeerFinished().length);
      log("reused", c.isSessionReused());
      log("ekm", c.exportKeyingMaterial(16, "label").length);
      c.setEncoding("utf8");
      c.write("ping");
    });
    c.on("data", (d) => log("client got", d));
    c.on("end", () => log("client end"));
    c.on("close", () => {
      log("client close");
      server.close(step2);
    });
  });
}

function step2() {
  // Self-signed from the client's view (no ca): rejected by default.
  const server = tls.createServer({ key, cert });
  server.on("tlsClientError", (e) => slog("server tlsClientError", e.code));
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    const c = tls.connect({ port, host: "127.0.0.1", servername: "agent1" });
    c.on("error", (e) => {
      log("client error", e.code, e.message);
      const d = tls.connect({ port, host: "127.0.0.1", servername: "agent1", rejectUnauthorized: false }, () => {
        log(
          "unauthorized ok",
          d.authorized,
          d.authorizationError && d.authorizationError.code,
          String(d.authorizationError)
        );
        d.end();
        d.on("close", () => server.close(step3));
      });
    });
  });
}

function step3() {
  // Hostname mismatch with a trusted CA.
  const server = tls.createServer({ key, cert });
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    const c = tls.connect({ port, host: "127.0.0.1", ca, servername: "wrong.example" });
    c.on("error", (e) => {
      log("mismatch", e.code, e.reason, e.message);
      server.close(step4);
    });
  });
}

function step4() {
  // Session resumption, TLS 1.2 so the session is ready at once.
  const server = tls.createServer({ key, cert, maxVersion: "TLSv1.2" }, (s) => s.end("x"));
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    const c = tls.connect({ port, host: "127.0.0.1", ca, servername: "agent1" }, () => {
      const session = c.getSession();
      log("tls12", c.getProtocol(), c.isSessionReused(), typeof session, session && session.length > 0);
      c.on("end", () => {
        const d = tls.connect({ port, host: "127.0.0.1", ca, servername: "agent1", session }, () => {
          log("resumed", d.isSessionReused(), d.getProtocol());
          d.on("end", () => server.close(step5));
          d.resume();
        });
      });
      c.resume();
    });
  });
}

function step5() {
  // Client certificates: the server requests and checks one.
  const server = tls.createServer({ key, cert, ca, requestCert: true, rejectUnauthorized: true }, (s) => {
    slog("server sees client", s.authorized, s.getPeerCertificate().subject.CN);
    s.end("ok");
  });
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    const c = tls.connect({ port, host: "127.0.0.1", ca, servername: "agent1", key, cert }, () => {
      c.resume();
      c.on("end", () => {
        const d = tls.connect({ port, host: "127.0.0.1", ca, servername: "agent1" });
        d.on("error", (e) => {
          log("no client cert", e.code);
          server.close(done);
        });
        d.on("data", () => {});
        d.on("end", () => {
          log("no client cert ended");
          server.close(done);
        });
      });
    });
  });
}

function done() {
  log("ciphers", tls.getCiphers().length, tls.getCiphers().slice(0, 3).join(","));
  log("roots", tls.rootCertificates.length, tls.rootCertificates[0].slice(0, 40));
  log(
    "checkServerIdentity",
    String(tls.checkServerIdentity("agent1", new (require("crypto").X509Certificate)(cert).toLegacyObject()))
  );
}

step1();
