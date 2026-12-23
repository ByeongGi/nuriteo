"use strict";
// An https server in this process and an https client in a child process, over loopback; plus
// http2-style ALPN selection on a tls server and a Unix-socket TLS pair.
const https = require("https");
const tls = require("tls");
const fs = require("fs");
const { spawn } = require("child_process");
const key = fs.readFileSync("keys/agent1-key.pem");
const cert = fs.readFileSync("keys/agent1-cert.pem");

const server = https.createServer({ key, cert }, (req, res) => {
  res.setHeader("x-proto", req.socket.getProtocol());
  res.end(JSON.stringify({ method: req.method, url: req.url, alpn: req.socket.alpnProtocol }));
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  const child = `
    const https = require('https');
    const fs = require('fs');
    const req = https.request({ host: 'localhost', port: ${port}, path: '/hello?x=1', ca: fs.readFileSync('keys/ca1-cert.pem'), servername: 'agent1', checkServerIdentity: () => undefined }, (res) => {
      let body = ''; const authorized = res.socket.authorized;
      res.on('data', (d) => body += d);
      res.on('end', () => { console.log(res.statusCode, res.headers['x-proto'], body, authorized); });
    });
    req.end();
  `;
  const p = spawn(process.execPath, ["-e", child], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.on("close", (code) => {
    console.log("child", code, out.trim());
    server.close(alpn);
  });
});

function alpn() {
  const s = tls.createServer({ key, cert, ALPNProtocols: ["h2", "http/1.1"] }, (sock) => {
    sock.end(sock.alpnProtocol || "none");
  });
  s.listen(0, "127.0.0.1", () => {
    const port = s.address().port;
    const tries = [["h2"], ["http/1.1"], ["h2", "http/1.1"], ["spdy/3"], undefined];
    let i = 0;
    const next = () => {
      if (i === tries.length) return s.close(cb);
      const offer = tries[i++];
      const c = tls.connect({ port, host: "127.0.0.1", rejectUnauthorized: false, ALPNProtocols: offer }, () => {
        let got = "";
        c.on("data", (d) => (got += d));
        c.on("end", () => {
          console.log("alpn", JSON.stringify(offer), c.alpnProtocol, got);
          next();
        });
      });
      c.on("error", (e) => {
        console.log("alpn", JSON.stringify(offer), "error", e.code);
        next();
      });
    };
    next();
  });
  const cb = () => {
    const s2 = tls.createServer(
      { key, cert, ALPNCallback: ({ protocols }) => (protocols.includes("b") ? "b" : undefined) },
      (sock) => sock.end("cb:" + sock.alpnProtocol)
    );
    s2.listen(0, "127.0.0.1", () => {
      const port = s2.address().port;
      const c = tls.connect({ port, host: "127.0.0.1", rejectUnauthorized: false, ALPNProtocols: ["a", "b"] }, () => {
        let got = "";
        c.on("data", (d) => (got += d));
        c.on("end", () => {
          console.log("alpncb", c.alpnProtocol, got);
          const d = tls.connect({ port, host: "127.0.0.1", rejectUnauthorized: false, ALPNProtocols: ["a"] });
          d.on("error", (e) => {
            console.log("alpncb reject", e.code);
            s2.close(unix);
          });
        });
      });
    });
  };
}

function unix() {
  const path = require("path").join(require("os").tmpdir(), "tls-test-" + process.pid + ".sock");
  try {
    fs.unlinkSync(path);
  } catch {}
  const s = tls.createServer({ key, cert }, (sock) => sock.end("over unix"));
  s.listen(path, () => {
    const c = tls.connect({ path, rejectUnauthorized: false }, () => {
      let got = "";
      c.on("data", (d) => (got += d));
      c.on("end", () => {
        console.log("unix", got, c.getProtocol());
        s.close(sni);
      });
    });
  });
}

function sni() {
  const ctx2 = tls.createSecureContext({
    key: fs.readFileSync("keys/agent2-key.pem"),
    cert: fs.readFileSync("keys/agent2-cert.pem")
  });
  const s = tls.createServer(
    { key, cert, SNICallback: (name, cb) => cb(null, name === "agent2" ? ctx2 : undefined) },
    (sock) => sock.end(sock.servername)
  );
  s.listen(0, "127.0.0.1", () => {
    const port = s.address().port;
    const c = tls.connect({ port, host: "127.0.0.1", servername: "agent2", rejectUnauthorized: false }, () => {
      const cn = c.getPeerCertificate().subject.CN;
      let got = "";
      c.on("data", (d) => (got += d));
      c.on("end", () => {
        console.log("sni", cn, got);
        s.close();
      });
    });
  });
}
