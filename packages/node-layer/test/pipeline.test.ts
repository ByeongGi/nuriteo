import assert from "node:assert/strict";

import { withTimeout } from "../../browser-host/test/kernel/harness.ts";
import { message } from "../../protocol/test/kernel-channel/harness.ts";
import { GuestProcess, openSession } from "./harness.ts";

const session = await openSession();
const { plumber, kernel } = session;
const fd = (n: number): string => `/proc/${session.plumberPid}/fd/${n}`;
const decoder = new TextDecoder();

try {
  await plumber.writeFiles({
    "/workspace/pipe/producer.js": "for (let i = 0; i < 2000; i++) process.stdout.write(`line ${i}\\n`); process.stdout.end('last\\n');",
    "/workspace/pipe/consumer.js":
      "let n = 0, bytes = 0, tail = ''; process.stdin.on('data', (d) => { bytes += d.length; const s = tail + d; const parts = s.split('\\n'); tail = parts.pop(); n += parts.length; }); process.stdin.on('end', () => console.log(n, bytes, tail === ''));"
  });
  const link = await plumber.pipe();
  const out = await plumber.pipe();
  const err = await plumber.pipe();
  const nullIn = "/dev/null";
  const producerTask = await kernel.client.spawn();
  const consumerTask = await kernel.client.spawn();
  const producer = new GuestProcess(producerTask.endpoint, { argv: ["/workspace/pipe/producer.js"], cwd: "/workspace/pipe", stdio: [nullIn, fd(link.write), fd(err.write)] });
  const consumer = new GuestProcess(consumerTask.endpoint, { argv: ["/workspace/pipe/consumer.js"], cwd: "/workspace/pipe", stdio: [fd(link.read), fd(out.write), fd(err.write)] });
  await withTimeout(Promise.all([producer.started, consumer.started]), 30_000, "both guests start");
  await plumber.request({ kind: "close", fds: [link.read, link.write, out.write, err.write] });
  const pumped = plumber.request({ kind: "pump", outputs: [out.read, err.read] });
  const [producerExit, consumerExit] = await withTimeout(Promise.all([producer.exited, consumer.exited]), 30_000, "both guests exit");
  const outputs = message((await withTimeout(pumped, 30_000, "drain"))["outputs"]);
  const stdout = outputs[String(out.read)];
  const stderr = outputs[String(err.read)];
  assert.equal(stderr instanceof Uint8Array ? decoder.decode(stderr) : "", "", "no errors on stderr");
  assert.equal(producerExit.code, 0);
  assert.equal(consumerExit.code, 0);
  const expectedBytes = Array.from({ length: 2000 }, (_v, i) => `line ${i}\n`).join("").length + "last\n".length;
  assert.equal(stdout instanceof Uint8Array ? decoder.decode(stdout) : "", `2001 ${expectedBytes} true\n`, "consumer read every line the producer wrote, then EOF");
  console.log("  ok two guest processes connected by a kernel pipe through their stdio");
  await producer.terminate();
  await consumer.terminate();
  await kernel.client.release(producerTask.task);
  await kernel.client.release(consumerTask.task);
} finally {
  await session.close();
}
