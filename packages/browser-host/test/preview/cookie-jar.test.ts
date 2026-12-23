// The preview's cookie jar against RFC 6265bis as Chrome applies it on http://localhost: which
// Set-Cookie values it keeps, the Cookie header it writes, what page script sees, and that the
// stored copy survives a new jar (a restarted service worker).
import assert from "node:assert/strict";

import type { Cookie, CookieStorage, RequestSite } from "../../src/preview/cookie-jar.ts";
import { CookieJar, defaultPath, parseSetCookie, pathMatches } from "../../src/preview/cookie-jar.ts";

const T0 = Date.UTC(2026, 0, 1);
const same: RequestSite = { crossSite: false, method: "GET", navigation: false };

function memoryStorage(): CookieStorage & { readonly rows: Map<string, Cookie> } {
  const rows = new Map<string, Cookie>();
  return {
    rows,
    load: async () => [...rows.values()],
    put: async (cookie) => void rows.set(`${cookie.name}\0${cookie.path}`, cookie),
    remove: async (name, path) => void rows.delete(`${name}\0${path}`)
  };
}

assert.equal(defaultPath("/a/b/c"), "/a/b");
assert.equal(defaultPath("/a"), "/");
assert.equal(defaultPath(""), "/");
assert.ok(pathMatches("/docs/x", "/docs") && pathMatches("/docs/", "/docs/") && pathMatches("/docs", "/docs"));
assert.ok(!pathMatches("/docsx", "/docs") && !pathMatches("/", "/docs"));

// Attributes, and what is rejected.
const parsed = parseSetCookie("sid=abc; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=60", "/login", T0);
assert.deepEqual(parsed, {
  name: "sid",
  value: "abc",
  path: "/",
  expires: T0 + 60_000,
  secure: true,
  httpOnly: true,
  sameSite: "strict",
  created: T0
});
assert.equal(
  parseSetCookie("a=1; Expires=Thu, 01 Jan 2026 00:01:00 GMT; Max-Age=5", "/", T0)?.expires,
  T0 + 5000,
  "Max-Age wins over Expires"
);
assert.equal(parseSetCookie("a=1; Expires=Thu, 01 Jan 2026 00:01:00 GMT", "/", T0)?.expires, T0 + 60_000);
assert.equal(parseSetCookie("a=1", "/x/y", T0)?.path, "/x", "the default path is the request's directory");
assert.equal(parseSetCookie("a=1; Path=relative", "/x/y", T0)?.path, "/x", "a Path not starting with / is ignored");
assert.equal(parseSetCookie("a=1; SameSite=bogus", "/", T0)?.sameSite, "lax", "an unknown SameSite is Lax");
assert.equal(
  parseSetCookie("a=1; Domain=localhost", "/", T0)?.name,
  "a",
  "Domain naming the guest's host is accepted (and still host-only)"
);
assert.equal(parseSetCookie("a=1; Domain=.localhost", "/", T0)?.name, "a");
assert.equal(
  parseSetCookie("a=1; Domain=example.com", "/", T0),
  undefined,
  "a Domain the host does not match is rejected"
);
assert.equal(
  parseSetCookie("a=1; Domain=preview.localhost", "/", T0),
  undefined,
  "the preview origin's own name is not the guest's host"
);
assert.equal(parseSetCookie("a=1; SameSite=None", "/", T0), undefined, "SameSite=None needs Secure");
assert.equal(parseSetCookie("__Secure-a=1", "/", T0), undefined);
assert.equal(parseSetCookie("__Host-a=1; Secure; Path=/; Domain=localhost", "/", T0), undefined);
assert.equal(parseSetCookie("__Host-a=1; Secure; Path=/", "/", T0)?.name, "__Host-a");
assert.equal(parseSetCookie("a=1; HttpOnly", "/", T0, true), undefined, "page script cannot set HttpOnly");
assert.equal(parseSetCookie("a=\x01", "/", T0), undefined);
assert.equal(parseSetCookie(`a=${"x".repeat(5000)}`, "/", T0), undefined, "larger than 4096 bytes");

const storage = memoryStorage();
const jar = new CookieJar(storage);
await jar.receive(
  [
    "sid=s1; Path=/; HttpOnly; SameSite=Lax",
    "theme=dark; Path=/",
    "csrf=t1; Path=/; SameSite=Strict",
    "shared=n; Path=/; Secure; SameSite=None",
    "deep=d; Path=/app/admin",
    "short=s; Max-Age=1",
    "rejected=x; Domain=other.test"
  ],
  "/login",
  T0
);
assert.equal(await jar.header("/", same, T0 + 10), "sid=s1; theme=dark; csrf=t1; shared=n; short=s");
assert.equal(
  await jar.header("/app/admin/users", same, T0 + 10),
  "deep=d; sid=s1; theme=dark; csrf=t1; shared=n; short=s",
  "longer paths first"
);
assert.equal(
  await jar.header("/", same, T0 + 2000),
  "sid=s1; theme=dark; csrf=t1; shared=n",
  "an expired cookie is no longer sent"
);
assert.equal(
  await jar.visible("/", T0 + 2000),
  "theme=dark; csrf=t1; shared=n",
  "HttpOnly cookies stay out of document.cookie"
);
assert.equal(
  await jar.header("/", { crossSite: true, method: "GET", navigation: true }, T0 + 2000),
  "sid=s1; theme=dark; shared=n",
  "a cross-site navigation carries Lax and None, not Strict"
);
assert.equal(
  await jar.header("/", { crossSite: true, method: "POST", navigation: true }, T0 + 2000),
  "shared=n",
  "a cross-site POST carries only None"
);

// Replacement keeps the creation time; deletion; page script.
await jar.receive(["theme=light; Path=/"], "/", T0 + 3000);
assert.equal(
  await jar.header("/", same, T0 + 3000),
  "sid=s1; theme=light; csrf=t1; shared=n",
  "a replaced cookie keeps its place"
);
await jar.receive(["csrf=; Path=/; Max-Age=0"], "/", T0 + 3000);
await jar.write("fromPage=1; path=/", "/", T0 + 3000);
await jar.write("sid=stolen; path=/", "/", T0 + 3000);
assert.equal(
  await jar.header("/", same, T0 + 3000),
  "sid=s1; theme=light; shared=n; fromPage=1",
  "page script adds cookies but cannot overwrite an HttpOnly one"
);

// A new jar over the same storage (a restarted service worker) sees the same cookies.
const restarted = new CookieJar(storage);
assert.equal(await restarted.header("/", same, T0 + 3000), "sid=s1; theme=light; shared=n; fromPage=1");
assert.ok(
  ![...storage.rows.values()].some((cookie) => cookie.name === "csrf" || cookie.name === "short"),
  "deleted and expired cookies leave storage"
);

console.log(
  "preview cookie jar test ok: attributes, rejections, path order, expiry, SameSite, HttpOnly, page script, and storage across a restart"
);
