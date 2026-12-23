const { AsyncLocalStorage } = require("node:async_hooks");
const http2 = require("node:http2");
const als = new AsyncLocalStorage();
const seen = new Map();
const mark = (label) => seen.set(label, als.getStore() ?? "-");
// HTTP/2 callbacks the binding makes: a session's own events run in the frame the session was made
// in, a stream's in the frame of the call that made it, pings and settings in the frame of the call
// that sent them. Each label is printed once; when a callback runs more than once, the last frame wins.
let server;
als.run("h2-server", () => {
  server = http2.createServer();
  server.on("session", (session) => {
    mark("server session event");
    session.on("ping", () => mark("server ping event"));
  });
  server.on("stream", (stream) => {
    mark("server stream event");
    stream.on("data", () => mark("server stream data"));
    stream.on("end", () => {
      mark("server stream end");
      stream.respond({ ":status": 200 }, { waitForTrailers: true });
      stream.on("wantTrailers", () => {
        mark("server wantTrailers");
        stream.sendTrailers({ done: "1" });
      });
      stream.end("ok", () => mark("server write callback"));
    });
    stream.on("close", () => mark("server stream close"));
  });
  server.listen(0, "127.0.0.1", () => mark("server listen callback"));
});
server.once("listening", () =>
  als.run("h2-client", () => {
    const client = http2.connect(`http://127.0.0.1:${server.address().port}`, () => mark("client connect callback"));
    client.on("remoteSettings", () => mark("client remoteSettings"));
    als.run("h2-ping", () => client.ping(Buffer.from("12345678"), () => mark("client ping callback")));
    als.run("h2-settings", () => client.settings({ enablePush: false }, () => mark("client settings callback")));
    als.run("h2-request", () => {
      const req = client.request({ ":path": "/", ":method": "POST" });
      req.on("response", () => mark("client response event"));
      req.on("data", () => mark("client data"));
      req.on("trailers", () => mark("client trailers"));
      req.on("end", () => mark("client end"));
      req.on("close", () => {
        mark("client stream close");
        client.close(() => {
          mark("client session close");
          server.close(() => {
            for (const [label, store] of [...seen].sort()) console.log(`${label}: ${store}`);
          });
        });
      });
      req.end("body", () => mark("client write callback"));
    });
  })
);
