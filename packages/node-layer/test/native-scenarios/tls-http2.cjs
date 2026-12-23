"use strict";
// HTTP/2 over TLS between two processes: createSecureServer (allowHTTP1), http2.connect over ALPN h2,
// and an https (HTTP/1.1) client served by the same server through the allowHTTP1 fallback.
const http2 = require("http2");
const fs = require("fs");
const { spawn } = require("child_process");
const key = fs.readFileSync("keys/agent1-key.pem");
const cert = fs.readFileSync("keys/agent1-cert.pem");
const server = http2.createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
  res.setHeader("x-alpn", req.socket.alpnProtocol || String(req.stream && req.stream.session.alpnProtocol));
  res.end(JSON.stringify({ version: req.httpVersion, method: req.method, path: req.url }));
});
server.listen(0, () => {
  const port = server.address().port;
  const child = `
    const http2 = require('http2'); const https = require('https'); const fs = require('fs');
    const ca = fs.readFileSync('keys/ca1-cert.pem');
    const client = http2.connect('https://localhost:${port}', { ca, servername: 'agent1', checkServerIdentity: () => undefined });
    client.on('error', (e) => console.log('h2 error', e.code));
    const req = client.request({ ':path': '/h2?x=1', ':method': 'POST' });
    let body = '';
    req.on('response', (h) => console.log('h2 status', h[':status'], h['x-alpn'], client.alpnProtocol, client.encrypted, client.socket.getProtocol()));
    req.setEncoding('utf8');
    req.on('data', (d) => body += d);
    req.on('end', () => {
      console.log('h2 body', body);
      client.close();
      https.get({ host: 'localhost', port: ${port}, path: '/h1', ca, servername: 'agent1', checkServerIdentity: () => undefined }, (res) => {
        let b = ''; res.on('data', (d) => b += d); res.on('end', () => console.log('h1', res.statusCode, res.httpVersion, res.headers['x-alpn'], b));
      });
    });
    req.end('payload');
  `;
  const p = spawn(process.execPath, ["-e", child], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.on("close", (code) => {
    console.log("child", code);
    console.log(out.trim());
    server.close();
  });
});
