/**
 * The network gateway without a kernel: its policy and its frames against the cases Core's tests
 * read too, the name server's messages, and the Node gateway against sockets of this process.
 */
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { MessageChannel } from "node:worker_threads";

import { ERRNO } from "../../../protocol/src/syscall-abi.ts";
import { answer, parseQuery } from "../../src/net/dns.ts";
import { GatewayRelay } from "../../src/net/gateway-relay.ts";
import {
  hostName,
  isPublicIp,
  mayResolve,
  mayReveal,
  parseGatewayPolicy,
  refuses
} from "../../src/net/gateway-policy.ts";
import {
  decodeFrame,
  encodeFrame,
  GATEWAY_DOWN,
  GATEWAY_WINDOW,
  RESOLVER_ADDRESS
} from "../../src/net/gateway-wire.ts";
import type { GatewayFrame } from "../../src/net/gateway-wire.ts";
import { formatIp, parseIp } from "../../src/net/ip.ts";
import type { Ip } from "../../src/net/ip.ts";
import { NodeGateway } from "../../src/net/node-gateway.ts";
import type { GatewayEvent, NodeGatewayOptions } from "../../src/net/node-gateway.ts";

const fixture = (name: string): unknown =>
  JSON.parse(fs.readFileSync(new URL(`../../../../tests/fixtures/network-gateway/${name}`, import.meta.url), "utf8"));
const ip = (text: string): Ip => parseIp(text) ?? assert.fail(`${text} is no address`);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const unhex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));

type Rules = { readonly allow: string[]; readonly deny?: string[] };
const policies = fixture("policy.json") as {
  rules: { valid: string[]; invalid: string[]; tooWide: string[] };
  public: { yes: string[]; no: string[] };
  connect: (Rules & {
    what: string;
    address: string;
    port: number;
    udp?: boolean;
    names?: string[];
    own?: boolean;
    refusal: string | null;
  })[];
  resolve: (Rules & { name: string; asks: boolean })[];
  reveal: (Rules & { address: string; shown: boolean })[];
};
for (const rule of policies.rules.valid) parseGatewayPolicy({ allow: [rule] });
for (const rule of policies.rules.invalid)
  assert.throws(() => parseGatewayPolicy({ allow: [rule] }), TypeError, `${JSON.stringify(rule)} must not parse`);
for (const rule of policies.rules.tooWide) {
  assert.throws(() => parseGatewayPolicy({ allow: [rule] }), /also opens/u, `${rule} opens a special range`);
  parseGatewayPolicy({ allow: [], deny: [rule] });
}
for (const address of policies.public.yes) assert.equal(isPublicIp(ip(address)), true, `${address} is public`);
for (const address of policies.public.no) assert.equal(isPublicIp(ip(address)), false, `${address} is not public`);
for (const { what, address, port, udp = false, names = [], own = false, refusal, ...rules } of policies.connect) {
  const refused = refuses(parseGatewayPolicy(rules), udp ? "udp" : "tcp", ip(address), port, names, own);
  assert.equal(refused ?? null, refusal, what);
}
for (const { name, asks, ...rules } of policies.resolve) {
  const host = hostName(name);
  const asked = host !== undefined && mayResolve(parseGatewayPolicy(rules), host);
  assert.equal(asked, asks, `${name} under ${JSON.stringify(rules)}`);
}
for (const { address, shown, ...rules } of policies.reveal)
  assert.equal(mayReveal(parseGatewayPolicy(rules), ip(address)), shown, `${address} under ${JSON.stringify(rules)}`);
console.log("  ok policy: rules, public addresses, connections, lookups");

type WireFields = { kind: string; id: number; address?: string; port?: number; bytes?: string; credit?: number };
/** A frame as the fixture writes it. */
function written(frame: GatewayFrame): unknown {
  switch (frame.kind) {
    case "open":
      return { kind: frame.kind, id: frame.id, address: formatIp(frame.to.ip), port: frame.to.port };
    case "datagram":
      return {
        kind: frame.kind,
        id: frame.id,
        address: formatIp(frame.peer.ip),
        port: frame.peer.port,
        bytes: hex(frame.bytes)
      };
    case "data":
      return { ...frame, bytes: hex(frame.bytes) };
    case "credit":
      return { kind: frame.kind, id: frame.id, credit: frame.bytes };
    case "resolved":
      return { ...frame, addresses: frame.addresses.map(formatIp) };
    default:
      return frame;
  }
}
const wire = fixture("wire.json") as { frames: { hex: string; frame: WireFields }[]; invalid: string[] };
for (const { hex: text, frame } of wire.frames) {
  const decoded = decodeFrame(unhex(text));
  assert.deepEqual(written(decoded), frame);
  assert.equal(hex(encodeFrame(decoded)), text);
}
for (const text of wire.invalid) assert.throws(() => decodeFrame(unhex(text)), TypeError, `${text} must not decode`);
console.log("  ok frames: each reads and writes as the fixture has it, and what is no frame is refused");

const labels = (name: string): string =>
  name
    .split(".")
    .map((label) => Buffer.from([label.length]).toString("hex") + Buffer.from(label).toString("hex"))
    .join("");
const query = (name: string, type: number, edns = ""): Uint8Array =>
  unhex(
    `abcd01000001000000000${edns === "" ? "000" : "001"}${labels(name)}00${type.toString(16).padStart(4, "0")}0001${edns}`
  );
const a = parseQuery(query("example.com", 1)) ?? assert.fail("a query of an A record");
assert.deepEqual([a.name, a.type, a.limit, a.edns], ["example.com", 1, 512, false]);
const both = { result: "found" as const, addresses: [ip("1.2.3.4"), ip("2001:db8::1")] };
assert.equal(
  hex(answer(a, both, 512)),
  `abcd81800001000100000000${labels("example.com")}0000010001c00c000100010000001e000401020304`
);
const many = { result: "found" as const, addresses: Array.from({ length: 32 }, (_v, at) => ip(`1.1.1.${at}`)) };
const cut = answer(a, many, 512);
assert.deepEqual([cut.byteLength, (cut[2] ?? 0) & 2, cut[7]], [29, 2, 0], "an answer too long is cut, and says so");
assert.equal(answer(a, many, 65_535)[7], 32, "and whole over TCP");
const wide = parseQuery(query("example.com", 1, "0000290800000000000000")) ?? assert.fail("a query with EDNS");
assert.deepEqual([wide.limit, answer(wide, many, wide.limit)[7]], [2048, 32]);
const rcode = (type: number, lookup?: Parameters<typeof answer>[1]): number =>
  (answer(parseQuery(query("x.example", type)) ?? assert.fail(), lookup, 512)[3] ?? 0) & 15;
assert.equal(rcode(28, { result: "found", addresses: [ip("1.2.3.4")] }), 0, "no IPv6 address is no error");
assert.equal(rcode(1, { result: "none", addresses: [] }), 3);
assert.equal(rcode(1, { result: "failed", addresses: [] }), 2);
assert.equal(rcode(12), 3);
assert.equal(rcode(15), 4);
for (const broken of [
  "",
  "abcd",
  "abcd8100000100000000000000010001",
  "abcd01000002000000000000",
  "abcd01000001000000000000c00c00010001"
])
  assert.equal(parseQuery(unhex(broken)), undefined, broken);
console.log("  ok names: answers, one too long, no such name, a failure, what is no query");

// The guest's side: what it asks of the name server, and what becomes of its connections when the way is gone.
{
  const { port1, port2 } = new MessageChannel();
  const frames: GatewayFrame[] = [];
  port2.on("message", (message: ArrayBuffer) => frames.push(decodeFrame(new Uint8Array(message))));
  const answers: Uint8Array[] = [];
  const ends: string[] = [];
  const relay = new GatewayRelay(
    {
      take: () => ({ data: new Uint8Array(0), fin: false }),
      give: () => 0,
      connected: (conn: number) => ends.push(`connected ${conn}`),
      failed: (conn: number, errno: number) => ends.push(`failed ${conn} ${errno}`),
      closed: (conn: number) => ends.push(`closed ${conn}`),
      reset: (conn: number) => ends.push(`reset ${conn}`),
      datagram: (_port: number, _from: unknown, data: Uint8Array) => answers.push(data)
    } as never,
    port1 as never
  );
  const resolver = { family: "inet", address: RESOLVER_ADDRESS, port: 53 } as const;
  // Waits for what is to come, however slow the machine; the assertions after it say what is missing.
  const until = async (done: () => boolean): Promise<void> => {
    for (const end = Date.now() + 10_000; !done() && Date.now() < end;)
      await new Promise((resolve) => setTimeout(resolve, 1));
  };
  // Names of bytes that are no host name would grow past a frame as text; the guest hears there is none.
  const wild = Buffer.concat([
    unhex("abcd01000001000000000000"),
    ...Array.from({ length: 3 }, () => Buffer.concat([Buffer.from([63]), Buffer.alloc(63, 0xff)])),
    unhex("0000010001")
  ]);
  relay.datagram(4000, resolver, wild);
  relay.datagram(4000, resolver, query("Example.COM", 1));
  relay.datagram(4000, resolver, query("example.com", 28));
  relay.connect(7, { family: "inet", address: "1.2.3.4", port: 80 });
  // Frames keep their order, so nothing else was sent before the last of these.
  await until(() => frames.length >= 2 && answers.length >= 1);
  assert.deepEqual(
    frames.map((frame) => [frame.kind, frame.id]),
    [
      ["resolve", 1],
      ["open", 7]
    ],
    "both families of a name are one lookup"
  );
  assert.equal(answers.length, 1);
  assert.equal((answers[0]?.[3] ?? 0) & 15, 3);
  port2.postMessage(GATEWAY_DOWN);
  await until(() => answers.length >= 3);
  assert.equal(answers.length, 3);
  assert.ok(
    answers.slice(1).every((reply) => ((reply[3] ?? 0) & 15) === 2),
    "a lookup cut short is a failure, not no name"
  );
  assert.deepEqual(ends, [`failed 7 ${ERRNO.ENETUNREACH}`, "reset 7"]);
  assert.equal(relay.open, 0);
  port1.close();
  port2.close();
  console.log("  ok relay: one lookup for both families, no frame for a name of any bytes, a lost way");
}

/** A gateway and the relay's end of its port, with what it said of itself. */
function gateway(options: NodeGatewayOptions) {
  const { port1, port2 } = new MessageChannel();
  const events: GatewayEvent[] = [];
  const served = new NodeGateway(port1 as never, { ...options, onEvent: (event) => events.push(event) });
  const frames: GatewayFrame[] = [];
  const waiting: (() => void)[] = [];
  port2.on("message", (message: ArrayBuffer) => {
    frames.push(decodeFrame(new Uint8Array(message)));
    for (const wake of waiting.splice(0)) wake();
  });
  return {
    served,
    events,
    send: (frame: GatewayFrame): void => port2.postMessage(encodeFrame(frame).buffer),
    /** The next frame that is not the greeting. */
    async next(): Promise<GatewayFrame> {
      for (;;) {
        const frame = frames.shift();
        if (frame === undefined) await new Promise<void>((resolve) => waiting.push(resolve));
        else if (frame.kind !== "hello") return frame;
      }
    },
    close: (): void => {
      served.close();
      port2.close();
    }
  };
}

const loopback = ip("127.0.0.1");
const echo = net.createServer({ allowHalfOpen: true }, (socket) => socket.on("error", () => undefined).pipe(socket));
await once(echo.listen(0, "127.0.0.1"), "listening");
const { port } = echo.address() as net.AddressInfo;
const openEcho = `127.0.0.1:${port}`;

// Closed unless an operator opened it: this machine, and the metadata service of a cloud.
{
  const g = gateway({ rules: { allow: ["public:*"] } });
  let id = 0;
  for (const closed of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "::ffff:127.0.0.1", "0.0.0.0"]) {
    id += 1;
    g.send({ kind: "open", id, to: { ip: ip(closed), port } });
    assert.deepEqual(await g.next(), { kind: "failed", id, reason: "policy" }, closed);
  }
  assert.deepEqual(g.events[0], { what: "refuse", target: openEcho, detail: "own-address" });
  g.close();
}

// What an operator opened, both ways, and the end of each stream.
{
  const g = gateway({ rules: { allow: [openEcho] } });
  g.send({ kind: "open", id: 9, to: { ip: loopback, port } });
  assert.deepEqual(await g.next(), { kind: "opened", id: 9 });
  g.send({ kind: "data", id: 9, bytes: unhex("68656c6c6f") });
  const seen = [await g.next(), await g.next()].sort((l, r) => l.kind.localeCompare(r.kind));
  assert.deepEqual(seen.map(written), [
    { kind: "credit", id: 9, credit: 5 },
    { kind: "data", id: 9, bytes: "68656c6c6f" }
  ]);
  g.send({ kind: "end", id: 9 });
  assert.deepEqual(await g.next(), { kind: "end", id: 9 });
  while (g.served.open > 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(g.events.at(-1), { what: "close", target: openEcho, sent: 5, received: 5 });
  g.close();
}

// A remote end is read no further than the relay gave credit for, and a relay that sends more than it may is cut off.
{
  const source = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.write(Buffer.alloc(GATEWAY_WINDOW * 3, 1));
  });
  await once(source.listen(0, "127.0.0.1"), "listening");
  const from = (source.address() as net.AddressInfo).port;
  const g = gateway({ rules: { allow: [`127.0.0.1:${from}`] } });
  g.send({ kind: "open", id: 1, to: { ip: loopback, port: from } });
  assert.equal((await g.next()).kind, "opened");
  let got = 0;
  const take = async (until: number): Promise<void> => {
    while (got < until) {
      const frame = await g.next();
      assert.equal(frame.kind, "data");
      got += frame.kind === "data" ? frame.bytes.byteLength : 0;
    }
  };
  await take(GATEWAY_WINDOW);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(got, GATEWAY_WINDOW);
  g.send({ kind: "credit", id: 1, bytes: 1000 });
  await take(GATEWAY_WINDOW + 1000);
  assert.equal(got, GATEWAY_WINDOW + 1000);
  for (let sent = 0; sent <= GATEWAY_WINDOW * 64; sent += 65_536)
    g.send({ kind: "data", id: 1, bytes: new Uint8Array(65_536) });
  for (let frame = await g.next(); frame.kind !== "reset"; frame = await g.next()) assert.notEqual(frame.kind, "end");
  g.close();
  source.close();
}

// A name is looked up once: the address it gave is checked and connected to, whatever the name says later.
{
  const answers = [["127.0.0.1"], ["8.8.8.8", "127.0.0.1", "10.0.0.1"], ["8.8.8.8"]];
  let lookups = 0;
  const resolve = async (): Promise<string[]> => answers[lookups++] ?? [];
  const g = gateway({ rules: { allow: ["rebind.example:80"] }, resolve });
  g.send({ kind: "resolve", id: 1, name: "rebind.example" });
  assert.deepEqual(
    await g.next(),
    { kind: "resolved", id: 1, result: "none", addresses: [] },
    "a private answer is hidden"
  );
  g.send({ kind: "resolve", id: 2, name: "ReBind.example." });
  const second = await g.next();
  assert.deepEqual(written(second), { kind: "resolved", id: 2, result: "found", addresses: ["8.8.8.8"] });
  g.send({ kind: "open", id: 3, to: { ip: loopback, port: 80 } });
  assert.deepEqual(await g.next(), { kind: "failed", id: 3, reason: "policy" });
  g.send({ kind: "open", id: 4, to: { ip: ip("8.8.4.4"), port: 80 } });
  assert.deepEqual(await g.next(), { kind: "failed", id: 4, reason: "policy" }, "an address no lookup gave");
  g.send({ kind: "resolve", id: 5, name: "secret-data.attacker.example" });
  assert.equal((await g.next()).kind, "resolved");
  assert.equal(lookups, 2, "a name no rule opens is not asked for, and connecting asks for none");
  g.close();
}

// Limits: connections at once, bytes, and time with nothing moving.
{
  const g = gateway({ rules: { allow: [openEcho] }, limits: { connections: 1, idleMs: 100, bytes: 20 } });
  g.send({ kind: "open", id: 1, to: { ip: loopback, port } });
  assert.equal((await g.next()).kind, "opened");
  g.send({ kind: "open", id: 2, to: { ip: loopback, port } });
  assert.deepEqual(await g.next(), { kind: "failed", id: 2, reason: "limit" });
  assert.deepEqual(await g.next(), { kind: "reset", id: 1 }, "an idle connection is closed");
  while (g.served.open > 0) await new Promise((resolve) => setTimeout(resolve, 5));
  g.send({ kind: "open", id: 3, to: { ip: loopback, port } });
  assert.equal((await g.next()).kind, "opened");
  g.send({ kind: "data", id: 3, bytes: new Uint8Array(21) });
  assert.deepEqual(await g.next(), { kind: "reset", id: 3 }, "past the bytes of the session");
  g.send({ kind: "open", id: 4, to: { ip: loopback, port } });
  assert.deepEqual(await g.next(), { kind: "failed", id: 4, reason: "limit" });
  g.close();
}

// Datagrams: an answer from the peer that was sent to, and none from or to another.
{
  const server = dgram.createSocket("udp4");
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  const stranger = dgram.createSocket("udp4");
  server.on("message", (data, from) => {
    stranger.send("stranger", from.port, from.address, () => server.send(`re:${data}`, from.port, from.address));
  });
  const peer = { ip: loopback, port: server.address().port };
  const g = gateway({ rules: { allow: [`127.0.0.1:${peer.port}`] } });
  g.send({ kind: "datagram", id: 5000, peer: { ip: loopback, port }, bytes: unhex("00") });
  g.send({ kind: "datagram", id: 5000, peer, bytes: unhex("6869") });
  assert.deepEqual(written(await g.next()), {
    kind: "datagram",
    id: 5000,
    address: "127.0.0.1",
    port: peer.port,
    bytes: Buffer.from("re:hi").toString("hex")
  });
  assert.equal(g.events[0]?.what, "refuse");
  assert.equal(g.served.open, 1);
  g.close();
  assert.equal(g.served.open, 0);
  server.close();
  stranger.close();
}
echo.close();
console.log("  ok gateway: refusals by default, an opened address, credit, rebinding, limits, datagrams");
