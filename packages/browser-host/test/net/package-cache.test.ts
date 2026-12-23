// The shared package cache (design 9.4): which URLs it may hold and under which key, the integrity
// every entry carries, the cache's own side (it alone fetches what it stores, bounded, LRU), and a
// kernel's client, which hands over only bytes whose digest checks and treats a cache that is
// wrong, slow, or gone as a miss. Ports are real MessageChannels.
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  integrityOf,
  matchesIntegrity,
  MAX_TARBALL_BYTES,
  PackageCacheClient,
  parseCacheReply,
  parseCacheRequest,
  tarballKey
} from "../../src/net/package-cache.ts";
import { MemoryTarballStore, PackageCacheService } from "../../src/net/package-cache-service.ts";

const REACT = "https://registry.npmjs.org/react/-/react-19.3.1.tgz";
const SCOPED = "https://registry.npmjs.org/@rolldown/binding-wasm32-wasi/-/binding-wasm32-wasi-1.0.0.tgz";
const sri = (bytes: Uint8Array): string => `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}`;
const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(text));

// Keys: registry tarballs over https, one key per URL however it is spelled; nothing else.
assert.equal(tarballKey(REACT), REACT);
assert.equal(tarballKey(SCOPED), SCOPED);
assert.equal(
  tarballKey("https://REGISTRY.npmjs.org:443/react/-/react-19.3.1.tgz"),
  REACT,
  "host case and the default port do not make a second entry"
);
assert.equal(
  tarballKey("https://registry.npmjs.org/@types%2fnode/-/node-22.0.0.tgz"),
  "https://registry.npmjs.org/@types%2fnode/-/node-22.0.0.tgz",
  "an encoded scope separator is still a tarball"
);
for (const refused of [
  "http://registry.npmjs.org/react/-/react-19.3.1.tgz",
  "https://registry.npmjs.org:8443/react/-/react-19.3.1.tgz",
  "https://user:secret@registry.npmjs.org/react/-/react-19.3.1.tgz",
  "https://registry.npmjs.org/react/-/react-19.3.1.tgz?x=1",
  "https://registry.npmjs.org/react/-/react-19.3.1.tgz#a",
  "https://registry.npmjs.org/react",
  "https://registry.npmjs.org/react/-/react-19.3.1.tar",
  "https://registry.npmjs.org/react/-/%2e%2e/x.tgz",
  "https://registry.npmjs.org/a/b/c/-/x.tgz",
  "https://registry.npmjs.org.evil.test/react/-/react-19.3.1.tgz",
  "https://fonts.gstatic.com/s/x/-/x.tgz",
  "not a url"
]) {
  assert.equal(tarballKey(refused), undefined, refused);
}
assert.equal(
  tarballKey("https://registry.npmjs.org/react/-/../../evil/-/x.tgz"),
  "https://registry.npmjs.org/evil/-/x.tgz",
  "dot segments resolve: the key is the URL the cache fetches, never another"
);

// Integrity: npm's SRI form, sha512 only.
const body = bytesOf("a tarball's bytes");
assert.equal(await integrityOf(body), sri(body));
assert.ok(await matchesIntegrity(body, sri(body)));
assert.ok(!(await matchesIntegrity(bytesOf("other bytes"), sri(body))));
assert.ok(
  !(await matchesIntegrity(body, `sha1-${crypto.createHash("sha1").update(body).digest("base64")}`)),
  "a weaker digest is not accepted"
);
assert.ok(!(await matchesIntegrity(body, "sha512-")));
const big = new Uint8Array(3 << 20).map((_value, at) => at % 251);
assert.equal(await integrityOf(big), sri(big), "large inputs encode correctly");

// Wire parsing: the cache does not trust the kernel, and the kernel does not trust the cache.
assert.deepEqual(parseCacheRequest({ kind: "get", id: 3, url: REACT }), { kind: "get", id: 3, url: REACT });
assert.deepEqual(parseCacheRequest({ kind: "suspect", url: REACT }), { kind: "suspect", url: REACT });
for (const junk of [
  null,
  7,
  { kind: "get", id: 0, url: REACT },
  { kind: "get", id: 1 },
  { kind: "put", id: 1, url: REACT },
  { kind: "clear", id: 1, url: REACT },
  { kind: "get", id: 1, url: "x".repeat(5000) }
]) {
  assert.equal(parseCacheRequest(junk), undefined, JSON.stringify(junk));
}
assert.equal(
  parseCacheReply({ kind: "tarball", id: 1, body: "bytes", integrity: sri(body), source: "cache" }),
  undefined
);
assert.equal(
  parseCacheReply({ kind: "tarball", id: 1, body: new ArrayBuffer(1), integrity: sri(body), source: "elsewhere" }),
  undefined
);
assert.equal(
  parseCacheReply({
    kind: "tarball",
    id: 1,
    body: new ArrayBuffer(MAX_TARBALL_BYTES + 1),
    integrity: "x",
    source: "cache"
  }),
  undefined
);
console.log("  ok package cache keys, integrity and messages");

/** A registry stand-in: tarballs by URL, and every fetch it saw. */
function registry(files: Map<string, Uint8Array>): {
  readonly fetch: typeof fetch;
  readonly seen: string[];
  delay: number;
} {
  const state = {
    seen: [] as string[],
    delay: 0,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      state.seen.push(url);
      assert.equal(init?.credentials, "omit", "the cache fetches without credentials");
      assert.equal(init?.redirect, "error", "the cache does not follow a redirect to another key's bytes");
      if (state.delay > 0) await new Promise((resolve) => setTimeout(resolve, state.delay));
      const file = files.get(url);
      return file === undefined
        ? new Response("not found", { status: 404 })
        : new Response(file.slice(), { status: 200, headers: { "content-length": String(file.byteLength) } });
    }) as typeof fetch
  };
  return state;
}

const tarballs = new Map<string, Uint8Array>([
  [REACT, bytesOf("react 19.3.1")],
  [SCOPED, bytesOf("rolldown wasm binding")]
]);

{
  // The cache fetches what it stores; a second project gets it without the registry.
  const store = new MemoryTarballStore();
  const upstream = registry(tarballs);
  let clock = 1;
  const service = new PackageCacheService({ store, fetch: upstream.fetch, now: () => clock++ });
  const first = await service.get(REACT);
  assert.equal(first.kind, "tarball");
  assert.ok(
    first.kind === "tarball" &&
      first.source === "network" &&
      first.integrity === sri(tarballs.get(REACT) ?? new Uint8Array())
  );
  const second = await service.get("https://registry.npmjs.org:443/react/-/react-19.3.1.tgz");
  assert.ok(
    second.kind === "tarball" &&
      second.source === "cache" &&
      Buffer.from(second.body).equals(Buffer.from(tarballs.get(REACT) ?? []))
  );
  assert.deepEqual(upstream.seen, [REACT], "the registry saw one request");

  // Concurrent requests for one tarball share the cache's fetch.
  upstream.delay = 20;
  const together = await Promise.all([service.get(SCOPED), service.get(SCOPED), service.get(SCOPED)]);
  assert.ok(together.every((answer) => answer.kind === "tarball"));
  assert.equal(upstream.seen.filter((url) => url === SCOPED).length, 1);
  upstream.delay = 0;

  // What it will not hold: other URLs, failures, oversized bodies.
  assert.equal((await service.get("https://registry.npmjs.org/react")).kind, "miss", "packuments are not tarballs");
  assert.equal((await service.get("https://registry.npmjs.org/missing/-/missing-1.0.0.tgz")).kind, "miss");
  assert.deepEqual(
    await service.usage(),
    { entries: 2, bytes: (tarballs.get(REACT)?.byteLength ?? 0) + (tarballs.get(SCOPED)?.byteLength ?? 0) },
    "a 404 is not stored"
  );
  const oversized = new PackageCacheService({
    store: new MemoryTarballStore(),
    fetch: (async () =>
      new Response(null, { status: 200, headers: { "content-length": String(MAX_TARBALL_BYTES + 1) } })) as typeof fetch
  });
  assert.equal((await oversized.get(REACT)).kind, "miss");

  // A damaged entry: `suspect` from a kernel drops it only after the cache saw the damage itself.
  assert.equal(await service.recheck(REACT), false, "an intact entry survives a kernel's claim");
  store.corrupt(REACT);
  assert.equal(await service.recheck(REACT), true);
  assert.equal((await service.usage()).entries, 1);

  assert.deepEqual(await service.clear(), { entries: 1, bytes: tarballs.get(SCOPED)?.byteLength });
  assert.deepEqual(await service.usage(), { entries: 0, bytes: 0 });
  console.log("  ok the cache fetches what it stores, once, and drops only what it finds damaged");
}

{
  // Bounded: the least recently used tarballs go first.
  const files = new Map(
    [1, 2, 3, 4].map(
      (n) => [`https://registry.npmjs.org/p${n}/-/p${n}-1.0.0.tgz`, new Uint8Array(100).fill(n)] as const
    )
  );
  let clock = 1;
  const store = new MemoryTarballStore();
  const service = new PackageCacheService({ store, fetch: registry(files).fetch, maxBytes: 300, now: () => clock++ });
  const url = (n: number): string => `https://registry.npmjs.org/p${n}/-/p${n}-1.0.0.tgz`;
  await service.get(url(1));
  await service.get(url(2));
  await service.get(url(3));
  await service.get(url(1)); // p1 is now more recent than p2
  await new Promise((resolve) => setTimeout(resolve, 0));
  await service.get(url(4));
  assert.deepEqual(await service.usage(), { entries: 3, bytes: 300 });
  assert.deepEqual(
    (await store.list()).map((entry) => entry.key).sort(),
    [url(1), url(3), url(4)],
    "p2, the least recently used, went"
  );
  console.log("  ok the cache stays within its bound, evicting the least recently used");
}

{
  // A kernel's client over a real port: hits, stores, and a cache that lies or vanishes.
  const store = new MemoryTarballStore();
  const upstream = registry(tarballs);
  const service = new PackageCacheService({ store, fetch: upstream.fetch });
  const channel = new MessageChannel();
  service.serve(channel.port2);
  const client = new PackageCacheClient(channel.port1, { timeoutMs: 2_000 });
  const stored = await client.get(REACT);
  assert.equal(stored?.source, "network");
  const hit = await client.get(REACT);
  assert.equal(hit?.source, "cache");
  assert.ok(hit !== undefined && Buffer.from(hit.body).equals(Buffer.from(tarballs.get(REACT) ?? [])));
  assert.equal(
    await client.get("https://registry.npmjs.org/react"),
    undefined,
    "the client does not ask about what the cache cannot hold"
  );
  assert.deepEqual(client.stats, { hits: 1, stored: 1, misses: 0, rejected: 0 });
  client.close();
  channel.port2.close();

  // A cache whose bytes do not have the digest it names: the client refuses them and says so.
  const lying = new MessageChannel();
  const suspected: string[] = [];
  lying.port2.addEventListener("message", (message: MessageEvent<unknown>) => {
    const request = parseCacheRequest(message.data);
    if (request?.kind === "suspect") suspected.push(request.url);
    if (request?.kind !== "get") return;
    const forged = new Uint8Array(Buffer.from("a trojan in react's place"));
    lying.port2.postMessage(
      {
        kind: "tarball",
        id: request.id,
        body: forged.buffer,
        integrity: sri(tarballs.get(REACT) ?? new Uint8Array()),
        source: "cache"
      },
      [forged.buffer]
    );
  });
  lying.port2.start();
  const wary = new PackageCacheClient(lying.port1, { timeoutMs: 2_000 });
  assert.equal(await wary.get(REACT), undefined, "forged bytes are not handed to npm");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(suspected, [REACT]);
  assert.equal(wary.stats.rejected, 1);
  wary.close();
  lying.port2.close();

  // A cache that never answers, and one that went away: the relay fetches for itself.
  const silent = new MessageChannel();
  silent.port2.start();
  const waiting = new PackageCacheClient(silent.port1, { timeoutMs: 50 });
  assert.equal(await waiting.get(REACT), undefined);
  waiting.close();
  assert.equal(await waiting.get(REACT), undefined, "a closed client answers at once");
  silent.port2.close();
  console.log("  ok a kernel's client hands over only bytes whose digest checks, and falls back on any failure");
}

console.log("package cache tests ok");
