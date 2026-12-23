// The preview reaching a guest's HTTP server: this thread runs the kernel (as the page's kernel
// worker does), sees the guest's listener in a port event, connects with KernelNet.accept through
// TestRelay.dial, and reads the response. The kernel worker that openSession boots has no message
// for accept/give/take, which is why this test runs the kernel in its own thread.
import assert from "node:assert/strict";
import type { PortEvent } from "../../../browser-host/src/kernel/kernel-host.ts";
import { ProcessHost } from "../../../browser-host/src/kernel/process-host.ts";
import { nodeWorkerRunners } from "../../../browser-host/src/kernel/worker-runner.ts";
import { kernelWasmBytes } from "../../../browser-host/test/kernel/harness.ts";
import { TestRelay } from "../../../browser-host/test/kernel/test-relay.ts";
import { AsyncClient, attachChannel, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys, waitStatus } from "../../../protocol/src/sys/index.ts";
import { withTimeout } from "../../../protocol/test/kernel-channel/harness.ts";
import { NODE_PATH } from "../../../process-runtime/src/index.ts";
import { DEFAULT_ENV, nativeModule, RUNNER_ENTRY } from "../harness.ts";
import { PROGRAM_PATHS } from "../programs.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const PORT = 5173;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SERVER = `
const http = require('node:http');
const server = http.createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    res.setHeader('content-type', 'text/plain');
    res.end(\`hello \${req.method} \${req.url} host=\${req.headers.host} from \${req.socket.remoteAddress}:\${req.socket.remotePort} body=\${body}\`);
    server.close();
  });
});
server.listen(${PORT});
`;

const ports: PortEvent[] = [];
let relay: TestRelay | undefined;
const host = await ProcessHost.boot(kernelWasmBytes(), {
  factory: await nodeWorkerRunners({
    entry: RUNNER_ENTRY.href,
    programs: new Set(PROGRAM_PATHS),
    shared: { native: nativeModule }
  }),
  onPortEvent: (event) => ports.push(event),
  relay: (net) => (relay = new TestRelay(net, []))
});
host.kernel.installPrograms(PROGRAM_PATHS);
const serving = host.kernel.run();
// Node does not count a pending Atomics.waitAsync as work; the kernel runs on this thread.
const keepAlive = setInterval(() => undefined, 1_000);
const opened = host.spawn();
const shell = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));

async function writeFile(path: string, text: string): Promise<void> {
  const fd = await shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
  await shell.write(fd, encoder.encode(text));
  await shell.close(fd);
}

async function readFile(path: string): Promise<string> {
  const fd = await shell.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
  const bytes = await shell.read(fd, 65_536);
  await shell.close(fd);
  return decoder.decode(bytes);
}

try {
  for (const fd of [0, 1, 2]) assert.equal(await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0), fd);
  try {
    await shell.mkdirat(AT.AT_FDCWD, "/workspace", 0o755);
  } catch (error) {
    if (!(error instanceof SyscallError && error.errno === ERRNO.EEXIST)) throw error;
  }
  await writeFile("/workspace/preview.js", SERVER);
  const log = await shell.openat(
    AT.AT_FDCWD,
    "/tmp/preview.log",
    O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC,
    0o644
  );
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, NODE_PATH, {
    argv: ["node", "/workspace/preview.js"],
    envp: Object.entries(DEFAULT_ENV).map(([key, value]) => `${key}=${value}`),
    actions: [
      { kind: "dup2", from: log, to: 1 },
      { kind: "dup2", from: log, to: 2 }
    ]
  });
  await shell.close(log);
  const failed = async (label: string): Promise<never> => {
    throw new Error(`${label}; the guest printed: ${await readFile("/tmp/preview.log")}`);
  };
  await withTimeout(
    (async () => {
      while (!ports.some((event) => event.pid === pid && event.listening))
        await new Promise((resolve) => setTimeout(resolve, 5));
    })(),
    20_000,
    "the guest's port event"
  ).catch(() => failed("no port event"));
  const announced = ports.find((event) => event.pid === pid && event.listening);
  assert.deepEqual(
    announced?.addr,
    { family: "inet6", address: "::", port: PORT, flowinfo: 0, scopeId: 0 },
    "server.listen(port) listens on the dual-stack wildcard"
  );
  if (relay === undefined) throw new Error("the host made no relay");
  const visitor = relay.dial(
    { family: "inet", address: "127.0.0.1", port: PORT },
    { family: "inet", address: "10.0.2.2", port: 40_000 }
  );
  visitor.send(
    encoder.encode(
      "POST /preview?x=1 HTTP/1.1\r\nHost: localhost:5173\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello"
    )
  );
  await visitor
    .until(() => visitor.guestEnded, "the response and the guest's end of stream", 20_000)
    .catch(() => failed(`no complete response (got ${JSON.stringify(visitor.text())})`));
  const response = visitor.text();
  assert.match(response, /^HTTP\/1\.1 200 OK\r\n/, "a status line");
  assert.match(response, /\r\ncontent-type: text\/plain\r\n/i);
  assert.match(response, /\r\nConnection: close\r\n/);
  assert.ok(
    response.endsWith("\r\n\r\nhello POST /preview?x=1 host=localhost:5173 from ::ffff:10.0.2.2:40000 body=hello"),
    `the body names the request and the preview's address: ${JSON.stringify(response)}`
  );
  const reaped = await withTimeout(shell.wait4(pid, 0), 20_000, "the guest's exit");
  assert.deepEqual(
    reaped.wstatus === null ? null : waitStatus(reaped.wstatus),
    { kind: "exited", code: 0 },
    "the guest exits once its server closed"
  );
  await withTimeout(
    (async () => {
      while (ports.at(-1)?.listening !== false) await new Promise((resolve) => setTimeout(resolve, 5));
    })(),
    5_000,
    "the port going away"
  );
  console.log(
    "  ok the preview sent an HTTP request into a guest http.createServer through KernelNet.accept and read the response"
  );
} finally {
  clearInterval(keepAlive);
  host.kernel.server.stop();
  await serving.catch(() => undefined);
}
