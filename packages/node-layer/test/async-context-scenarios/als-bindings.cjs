const { AsyncLocalStorage } = require("node:async_hooks");
const fs = require("node:fs");
const net = require("node:net");
const http = require("node:http");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const dns = require("node:dns");
const { execFile } = require("node:child_process");
const als = new AsyncLocalStorage();
const seen = new Map();
const mark = (label) => seen.set(label, als.getStore() ?? "-");
const noise = () => {
  for (let i = 0; i < 3; i++) als.run(`noise${i}`, () => setTimeout(() => {}, i));
};
const file = `${__dirname}/data.txt`;
fs.writeFileSync(file, "hello");
// A server's close callback is left out: it runs in the frame of whichever connection closes last,
// and the order of the two ends' closes is not one Node guarantees.
const steps = [];
const step = (name, run) => steps.push([name, run]);
step(
  "fs",
  () =>
    new Promise((done) => {
      als.run("fs", () => {
        fs.readFile(file, "utf8", () => {
          mark("fs.readFile callback");
        });
        fs.stat(file, () => mark("fs.stat callback"));
        fs.promises.readFile(file).then(() => mark("fs.promises then"));
        const stream = fs.createReadStream(file);
        stream.on("data", () => mark("fs read stream data"));
        stream.on("close", () => {
          mark("fs read stream close");
          done();
        });
      });
      noise();
    })
);
step(
  "net",
  () =>
    new Promise((done) => {
      let server;
      als.run("net-server", () => {
        server = net.createServer((socket) => {
          mark("net connection listener");
          socket.on("data", () => {
            mark("net server socket data");
            socket.end("bye");
          });
          socket.on("close", () => mark("net server socket close"));
        });
        server.listen(0, "127.0.0.1", () => mark("net listen callback"));
      });
      server.once("listening", () =>
        als.run("net-client", () => {
          const client = net.connect(server.address().port, "127.0.0.1", () => {
            mark("net connect callback");
            client.write("hi", () => mark("net write callback"));
          });
          client.on("data", () => mark("net client data"));
          client.on("close", () => {
            mark("net client close");
            server.close(() => done());
          });
        })
      );
    })
);
step(
  "http",
  () =>
    new Promise((done) => {
      let server;
      als.run("http-server", () => {
        server = http.createServer((req, res) => {
          mark("http request listener");
          req.on("data", () => mark("http request data"));
          req.on("end", () => {
            mark("http request end");
            res.end("ok");
          });
        });
        server.listen(0, "127.0.0.1");
      });
      server.once("listening", () =>
        als.run("http-client", () => {
          const req = http.request(
            { port: server.address().port, host: "127.0.0.1", method: "POST", agent: false },
            (res) => {
              mark("http response callback");
              res.on("data", () => mark("http response data"));
              res.on("end", () => {
                mark("http response end");
                server.close(() => done());
              });
            }
          );
          req.end("body");
        })
      );
    })
);
step(
  "zlib",
  () =>
    new Promise((done) => {
      als.run("zlib", () =>
        zlib.gzip("abc", () => {
          mark("zlib.gzip callback");
          done();
        })
      );
      noise();
    })
);
step(
  "crypto",
  () =>
    new Promise((done) => {
      als.run("crypto", () => {
        crypto.randomBytes(8, () => mark("crypto.randomBytes callback"));
        crypto.randomFill(Buffer.alloc(8), () => {
          mark("crypto.randomFill callback");
          done();
        });
      });
      noise();
    })
);
step(
  "dns",
  () =>
    new Promise((done) => {
      als.run("dns", () =>
        dns.lookup("localhost", () => {
          mark("dns.lookup callback");
          done();
        })
      );
      noise();
    })
);
step(
  "child",
  () =>
    new Promise((done) => {
      als.run("child", () => {
        const child = execFile(process.execPath, ["-e", "process.stdout.write('x')"], () => {
          mark("execFile callback");
        });
        child.stdout.on("data", () => mark("child stdout data"));
        child.on("exit", () => mark("child exit event"));
        child.on("close", () => {
          mark("child close event");
          done();
        });
      });
      noise();
    })
);
(async () => {
  for (const [name, run] of steps) await als.run(`runner-${name}`, run);
  for (const [label, store] of [...seen].sort()) console.log(`${label}: ${store}`);
})();
