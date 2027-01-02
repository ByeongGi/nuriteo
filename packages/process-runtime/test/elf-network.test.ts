/**
 * Programs of Alpine Linux for riscv64 that talk to servers outside the kernel, through the network
 * gateway: curl, wget, git, pip and nc, with names from the gateway and TLS of their own OpenSSL.
 * The servers are this process's, standing in for an address of a documentation network that the
 * gateway is told to open, so nothing here needs the internet. With `NURITEO_TEST_INTERNET=1` curl also fetches a page from it.
 *
 * Needs `pnpm build:elf-fixtures`, and git and openssl on the host.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns/promises";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { MessageChannel } from "node:worker_threads";

import { zipSync } from "fflate";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, NETWORK_ROOT, NFT_PACKAGES } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { formatIp } from "../../browser-host/src/net/ip.ts";
import { NodeGateway } from "../../browser-host/src/net/node-gateway.ts";
import type { GatewayEvent } from "../../browser-host/src/net/node-gateway.ts";
import { configureResolver } from "../../browser-host/src/net/resolver-config.ts";
import { authority, handler, repository, serve, temporary } from "./gateway-servers.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, withTimeout } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const LEFT_OUT = /^usr\/share\/(man|doc|info|licenses)(\/|$)|__pycache__/u;
const ENV = [
  "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
  "HOME=/tmp",
  "GIT_CONFIG_NOSYSTEM=1",
  "PYTHONDONTWRITEBYTECODE=1",
  "PIP_DISABLE_PIP_VERSION_CHECK=1"
];
const NAME = "files.test";
const INTERNET = process.env["NURITEO_TEST_INTERNET"] === "1";

const dir = temporary();
const tls = authority(dir, NAME);
const head = repository(path.join(dir, "project.git"));
const big = randomBytes(8 << 20);
const sum = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** A package for pip, made here: a module with one function and a program that calls it. */
const wheelName = "greeting_test-1.0-py3-none-any.whl";
const info = "greeting_test-1.0.dist-info";
const utf8 = new TextEncoder();
const wheel = Buffer.from(
  zipSync({
    "greeting_test.py": utf8.encode("def main():\n    print('installed by pip')\n"),
    [`${info}/METADATA`]: utf8.encode("Metadata-Version: 2.1\nName: greeting-test\nVersion: 1.0\n"),
    [`${info}/WHEEL`]: utf8.encode("Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n"),
    [`${info}/entry_points.txt`]: utf8.encode("[console_scripts]\ngreeting-test = greeting_test:main\n"),
    [`${info}/RECORD`]: utf8.encode(
      `greeting_test.py,,\n${info}/METADATA,,\n${info}/WHEEL,,\n${info}/entry_points.txt,,\n${info}/RECORD,,\n`
    )
  })
);
const files = new Map<string, Buffer | string>([
  ["/hello", "hello from outside\n"],
  ["/big", big],
  ["/simple/greeting-test/", `<a href="/${wheelName}#sha256=${sum(wheel)}">${wheelName}</a>`],
  [`/${wheelName}`, wheel]
]);
const plain = await serve(handler(files, dir));
const secure = await serve(handler(files, dir), tls);
/** Sends back what it gets, and ends only after the client has. */
const echo = net.createServer({ allowHalfOpen: true }, (socket) => {
  const parts: Buffer[] = [];
  socket.on("error", () => undefined);
  socket.on("data", (part: Buffer) => parts.push(part));
  socket.on("end", () => socket.end(Buffer.concat([Buffer.from("all of: "), ...parts])));
});
await once(echo.listen(0, "127.0.0.1"), "listening");
const echoPort = (echo.address() as net.AddressInfo).port;
const udp = dgram.createSocket("udp4");
udp.on("message", (data, from) => udp.send(`udp ${data}`, from.port, from.address));
udp.bind(0, "127.0.0.1");
await once(udp, "listening");
/** A server the gateway is not told to open. */
const closed = await serve((_request, response) => response.end("the guest must not read this\n"));
/** A port where nothing listens. */
const unused = net.createServer();
await once(unused.listen(0, "127.0.0.1"), "listening");
const unusedPort = (unused.address() as net.AddressInfo).port;
unused.close();

const events: GatewayEvent[] = [];
const { port1, port2 } = new MessageChannel();
/** TEST-NET-2, which is nobody's: not public, so each port of it needs its own rule. */
const SERVER = "198.51.100.7";
/** The ports of the stand-in address and what answers there; 82 is reachable but for the policy. */
const PORTS = new Map([
  [80, plain.port],
  [443, secure.port],
  [7, echoPort],
  [9, udp.address().port],
  [81, unusedPort],
  [82, closed.port]
]);
const opened = [80, 443, 7, 9, 81].map((port) => `198.51.100.0/24:${port}`);
const gateway = new NodeGateway(port1 as never, {
  rules: { allow: ["*.test:*", ...opened, ...(INTERNET ? ["public:443"] : [])] },
  route: ({ ip, port }) => {
    const host = formatIp(ip);
    const local = host.startsWith("198.51.100.") ? PORTS.get(port) : undefined;
    return local === undefined ? { host, port } : { host: "127.0.0.1", port: local };
  },
  resolve: async (name) => {
    if (name === NAME) return [SERVER];
    // More than a datagram of DNS holds: the C library asks again over TCP.
    if (name === "many.test") return Array.from({ length: 32 }, (_v, at) => `198.51.100.${at + 1}`);
    // An address the gateway hides, as if an attacker's name pointed into the network.
    if (name === "inside.test") return ["169.254.169.254", "10.0.0.1"];
    if (name === "broken.test") throw new Error("the resolver does not answer");
    if (name.endsWith(".test")) return [];
    return (await dns.lookup(name, { all: true })).map(({ address }) => address);
  },
  onEvent: (event) => events.push(event)
});

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, [], { rv64 }, undefined, { network: { gateway: port2 as never } });

async function run(script: string, ms = 120_000, as = machine): Promise<string> {
  const child = await spawn(as, ["sh", "-c", script], { path: "/bin/sh", env: ENV });
  const output = await withTimeout(drain(as, child.stdoutFd), ms, script);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, `${script}\n${output}`);
  return output;
}
const said = (what: string, started: number): void =>
  console.log(`  ok ${what} (${Math.round(performance.now() - started)} ms)`);

try {
  const root = await asRoot(machine);
  await installRoot(
    root.shell,
    alpineRoot([...NETWORK_ROOT, ...NFT_PACKAGES]).filter((entry) => !LEFT_OUT.test(entry.path))
  );
  const busybox = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox" });
  await drain(root, busybox.stdoutFd);
  await wait(root, busybox.pid);
  await configureResolver(root.shell, true);
  assert.equal(
    await run(`curl -sS https://${NAME}/hello 2>/dev/null; echo $?`),
    "60\n",
    "the guest checks the certificate itself"
  );
  // What an administrator does for an authority of their own: curl, git and pip read this bundle.
  const bundle = await root.shell.openat(AT.AT_FDCWD, "/etc/ssl/certs/ca-certificates.crt", O.O_WRONLY | O.O_APPEND, 0);
  await root.shell.write(bundle, tls.ca);
  await root.shell.close(bundle);

  const http = `http://${NAME}`;
  const https = `https://${NAME}`;
  let started = performance.now();
  assert.equal(
    await run(`cat /etc/resolv.conf; wget -q -O - ${http}/hello`),
    "nameserver 10.0.2.3\nhello from outside\n"
  );
  assert.match(await run(`nslookup ${NAME}`), /Address:\s+198\.51\.100\.7/u);
  assert.equal(await run(`wget -q -O - http://many.test/hello`), "hello from outside\n");
  assert.match(await run("wget -O - http://nowhere.test/ 2>&1 || true"), /bad address 'nowhere\.test/u);
  said("names over UDP, over TCP when there are many addresses, and none", started);

  started = performance.now();
  assert.equal(await run(`curl -sS ${https}/hello`), "hello from outside\n");
  assert.equal(await run(`curl -sS ${https}/big | sha256sum`), `${sum(big)}  -\n`);
  assert.equal(
    await run(`curl -sS ${https}/big -o /tmp/big && curl -sS --data-binary @/tmp/big ${https}/`),
    `${sum(big)}\n`
  );
  assert.equal(await run(`curl -sS https://nowhere.test/ 2>/dev/null; echo $?`), "6\n");
  said("curl: HTTPS with the guest's OpenSSL, 8 MB down and up, a certificate it does not trust", started);

  started = performance.now();
  assert.equal(
    await run(`curl -sS -m 2 ${http}/slow 2>/dev/null; echo $?`),
    "28\n",
    "a time limit of the program's own"
  );
  assert.equal(
    await run(`curl -sS http://127.0.0.1:${plain.port}/ 2>&1 | grep -c 'Could not connect'`),
    "1\n",
    "the guest's own loopback is its own"
  );
  assert.equal(await run(`printf 'one two' | nc ${NAME} 7`), "all of: one two", "half a connection closed");
  assert.equal(await run(`printf 'hi' | nc -u -w 2 ${NAME} 9`), "udp hi");
  assert.match(await run(`curl -sS http://${NAME}:81/ 2>&1 || true`), /Could not connect|refused/u);
  said("time limits, a half-closed connection, datagrams, a port where nothing listens", started);

  started = performance.now();
  const refusals = (target: string): number =>
    events.filter((event) => event.what === "refuse" && event.target === target).length;
  const attempt = (url: string): Promise<string> => run(`curl -sS -m 10 ${url} 2>&1; echo $?`);
  assert.match(await attempt(`http://${NAME}:82/`), /\n7\n$/u);
  assert.equal(refusals(`${SERVER}:82`), 1);
  // Mapped IPv6 is the same address, by a longer name.
  assert.match(await attempt("http://169.254.169.254/latest/meta-data/"), /\n7\n$/u);
  assert.match(await attempt("http://[::ffff:169.254.169.254]/"), /\n7\n$/u);
  assert.equal(refusals("169.254.169.254:80"), 2);
  assert.match(await attempt("http://10.0.0.1/"), /\n7\n$/u);
  assert.equal(refusals("10.0.0.1:80"), 1);
  assert.match(await attempt("http://inside.test/"), /\n6\n$/u, "a name that points inside has no address");
  assert.equal(
    await run(
      `python3 -c "
import errno, socket
s = socket.socket()
try: s.connect(('169.254.169.254', 80))
except OSError as e: print(errno.errorcode[e.errno])
s = socket.socket(); s.setblocking(False)
print(errno.errorcode[s.connect_ex(('10.0.0.1', 80))])
import select; select.select([], [s], [], 10)
print(errno.errorcode[s.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)])
s = socket.create_connection(('${NAME}', 80))
s.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
print(s.getsockname()[0], s.getpeername() == ('${SERVER}', 80))
"`
    ),
    "EACCES\nEINPROGRESS\nEACCES\n10.0.2.15 True\n"
  );
  said("what the operator did not open stays closed: this machine, cloud metadata, private addresses", started);

  started = performance.now();
  assert.equal(
    await run(
      `cd /tmp && git clone -q ${https}/git/project.git && cd project && git rev-parse HEAD && cat README && wc -c < data
git -c user.name=Guest -c user.email=guest@example.test commit -q --allow-empty -m pushed && git push -q origin main 2>&1 && git log --format=%s`
    ),
    `${head}\nsecond\n300000\npushed\nsecond\nfirst\n`
  );
  said("git: a clone and a push over HTTPS", started);

  started = performance.now();
  assert.equal(
    await run(
      `pip install -q --break-system-packages --no-cache-dir --target /tmp/site --index-url ${https}/simple/ --cert /etc/ssl/certs/ca-certificates.crt greeting-test 2>&1 && PYTHONPATH=/tmp/site /tmp/site/bin/greeting-test`,
      300_000
    ),
    "installed by pip\n"
  );
  said("pip: a package from an index, and the program it installs", started);

  started = performance.now();
  const before = refusals(`${SERVER}:82`);
  // A container as podman makes one: its network leads out by a bridge and the address of the host.
  assert.equal(
    await run(
      `exec 2>&1; mkdir -p /var/run; ip netns add box; ip link add br0 type bridge; ip addr add 10.88.0.1/16 dev br0; ip link set br0 up
ip link add port type veth peer name eth0 netns box; ip link set port master br0 up
ip -n box addr add 10.88.0.2/16 dev eth0; ip -n box link set eth0 up; ip -n box route add default via 10.88.0.1
echo 1 > /proc/sys/net/ipv4/ip_forward; I="ip netns exec box"
$I curl -s -m 2 -o /dev/null http://${SERVER}/hello; echo "its own address: $?"
nft "add table ip nat; add chain ip nat post { type nat hook postrouting priority srcnat; }; add rule ip nat post ip saddr 10.88.0.0/16 oifname eth0 masquerade"
$I curl -sS ${https}/hello; $I curl -sS ${https}/big | sha256sum
$I curl -s -m 10 -o /dev/null http://${NAME}:82/; echo $?; $I curl -s -m 10 -o /dev/null http://10.0.0.1/; echo $?
printf hi | $I nc -u -w 2 ${NAME} 9; echo; nft delete table ip nat; ip netns del box; ip link del br0`,
      120_000,
      root
    ),
    `its own address: 28\nhello from outside\n${sum(big)}  -\n7\n7\nudp hi\n`
  );
  assert.equal(refusals(`${SERVER}:82`), before + 1, "the policy is the same for a container");
  said("a container's network leads through the gateway once it is masqueraded, by the same policy", started);

  for (let tries = 0; gateway.open > 0 && tries < 100; tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(gateway.open <= 2, `only the two datagram peers may still be open, got ${gateway.open}`);
  assert.ok(
    events.every((event) => !JSON.stringify(event).includes("hello")),
    "the log has where to and how much, not what"
  );

  if (INTERNET) {
    started = performance.now();
    assert.match(await run("curl -sS https://example.com/"), /Example Domain/u);
    said("the internet: https://example.com", started);
  }
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
  gateway.close();
  for (const server of [plain, secure, closed]) server.close();
  echo.close();
  udp.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log("outside servers through the network gateway: curl, wget, nc, git, pip");
