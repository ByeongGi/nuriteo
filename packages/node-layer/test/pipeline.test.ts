import assert from "node:assert/strict";

import { withTimeout } from "../../browser-host/test/kernel/harness.ts";
import { message } from "../../protocol/test/kernel-channel/harness.ts";
import { NODE_PATH } from "../../process-runtime/src/index.ts";
import { DEFAULT_ENV, openSession } from "./harness.ts";

const session = await openSession();
const { plumber } = session;
const decoder = new TextDecoder();
const envp = Object.entries(DEFAULT_ENV).map(([key, value]) => `${key}=${value}`);

try {
  await plumber.writeFiles({
    "/workspace/pipe/producer.js":
      "for (let i = 0; i < 2000; i++) process.stdout.write(`line ${i}\\n`); process.stdout.end('last\\n');",
    "/workspace/pipe/consumer.js":
      "let n = 0, bytes = 0, tail = ''; process.stdin.on('data', (d) => { bytes += d.length; const s = tail + d; const parts = s.split('\\n'); tail = parts.pop(); n += parts.length; }); process.stdin.on('end', () => console.log(n, bytes, tail === ''));"
  });
  const link = await plumber.pipe();
  const out = await plumber.pipe();
  const err = await plumber.pipe();
  const chdir = { kind: "chdir", path: "/workspace/pipe" };
  const producer = await plumber.spawn({
    path: NODE_PATH,
    argv: ["node", "producer.js"],
    envp,
    actions: [{ kind: "dup2", from: link.write, to: 1 }, { kind: "dup2", from: err.write, to: 2 }, chdir]
  });
  const consumer = await plumber.spawn({
    path: NODE_PATH,
    argv: ["node", "consumer.js"],
    envp,
    actions: [
      { kind: "dup2", from: link.read, to: 0 },
      { kind: "dup2", from: out.write, to: 1 },
      { kind: "dup2", from: err.write, to: 2 },
      chdir
    ]
  });
  await plumber.request({ kind: "close", fds: [link.read, link.write, out.write, err.write] });
  const outputs = message(
    (await withTimeout(plumber.request({ kind: "pump", outputs: [out.read, err.read] }), 30_000, "drain"))["outputs"]
  );
  const statuses = [await plumber.wait(producer), await plumber.wait(consumer)];
  const stdout = outputs[String(out.read)];
  const stderr = outputs[String(err.read)];
  assert.equal(stderr instanceof Uint8Array ? decoder.decode(stderr) : "", "", "no errors on stderr");
  assert.deepEqual(statuses, [
    { kind: "exited", code: 0 },
    { kind: "exited", code: 0 }
  ]);
  const expectedBytes = Array.from({ length: 2000 }, (_v, i) => `line ${i}\n`).join("").length + "last\n".length;
  assert.equal(
    stdout instanceof Uint8Array ? decoder.decode(stdout) : "",
    `2001 ${expectedBytes} true\n`,
    "consumer read every line the producer wrote, then EOF"
  );
  console.log("  ok two Node processes connected by a kernel pipe through their inherited stdio");
} finally {
  await session.close();
}
