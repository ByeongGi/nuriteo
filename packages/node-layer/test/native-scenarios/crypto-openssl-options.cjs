const crypto = require("crypto");
const { spawnSync } = require("child_process");
const run = (args) => {
  const r = spawnSync(process.execPath, args, { encoding: "utf8" });
  return [
    r.status,
    r.stdout.trim(),
    r.stderr
      .trim()
      .split("\n")
      .pop()
      .replace(/^[^ ]*node: /, "node: ")
  ].join(" | ");
};
console.log(JSON.stringify(crypto.secureHeapUsed()));
try {
  crypto.setEngine("foo");
} catch (e) {
  console.log(e.code, e.message);
}
try {
  crypto.setEngine("dynamic");
  console.log("dynamic ok");
} catch (e) {
  console.log(e.code, e.message);
}
console.log(run(["--secure-heap=3", "-e", "0"]));
console.log(run(["--secure-heap=4096", "--secure-heap-min=3", "-e", "0"]));
console.log(run(["--use-openssl-ca", "--use-bundled-ca", "-e", "0"]));
console.log(
  run(["--openssl-config=/nonexistent", "-p", 'require("crypto").createHash("sha256").update("x").digest("hex")'])
);
console.log(run(["--tls-cipher-list=ABC", "-p", 'require("tls").DEFAULT_CIPHERS']));
console.log(run(["-p", 'require("tls").DEFAULT_CIPHERS === require("crypto").constants.defaultCoreCipherList']));
// Node has a secure heap here; wasm has none and says so on stderr, which is left out.
console.log(
  run(["--secure-heap=4096", "-p", 'JSON.stringify(require("crypto").secureHeapUsed())'])
    .split(" | ")
    .slice(0, 2)
    .join(" | ")
);
