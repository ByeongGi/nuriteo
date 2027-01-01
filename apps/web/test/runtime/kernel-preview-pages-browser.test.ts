/**
 * What ordinary servers answer, in the Studio's preview pane on the virtual kernel, in Chrome: pages
 * loaded after the preview's signed origin expired, a page the guest streams, a page in another
 * charset, pages whose headers forbid framing or allow scripts by nonce, and documents that are not
 * HTML, which the pane's back, reload and address bar must be able to leave. Then what a login needs:
 * cookies on the WebSocket handshake and a back button that gets past redirects; the browser's
 * languages; and the same page in the pop-out window.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildFixture,
  followTerminal,
  kernelScreen,
  openTerminal,
  paneFrame,
  profileContext,
  SCRATCH,
  startServer,
  studioReady,
  type,
  waitForPrompt
} from "./kernel-terminal-harness.ts";
import { PROJECT } from "./kernel-preview-harness.ts";

const PORT = 3000;
/** Long enough to open the preview, short enough to wait out. */
const PREVIEW_TTL_MS = 10_000;

const SERVER = `const http = require('node:http');
const { createHash } = require('node:crypto');
const page = (text, extra = '') => '<!doctype html><html><head><title>t</title>' + extra + '</head><body><h1 id="t">' + text + '</h1></body></html>';
const server = http.createServer((req, res) => {
  const html = (body, headers = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(body); };
  switch (req.url) {
    case '/': return html(page('home'));
    case '/two': return html(page('two'));
    case '/json': res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true}');
    case '/text': return res.end('just text');
    case '/stream':
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<!doctype html><html><head><title>t</title></head><body><p id="shell">loading</p>');
      globalThis.finish = () => res.end('<p id="late">done</p></body></html>');
      return;
    case '/finish': globalThis.finish(); return res.end('ok');
    case '/euc-kr':
      res.writeHead(200, { 'content-type': 'text/html; charset=euc-kr' });
      return res.end(Buffer.from(page('\\xb0\\xa1'), 'latin1'));
    case '/framing': return html(page('framing'), { 'x-frame-options': 'SAMEORIGIN', 'content-security-policy': "default-src 'self';frame-ancestors 'self';img-src 'none'" });
    case '/nonce': return html(page('nonce', '<script nonce="n0nce">document.cookie = "seen=1"</script>'), { 'content-security-policy': "script-src 'nonce-n0nce' 'strict-dynamic'; frame-ancestors 'none'" });
    case '/login': return html(page('login'), { 'set-cookie': ['sid=s1; Path=/; HttpOnly; SameSite=Strict', 'theme=dark; Path=/', 'other=1; Path=/elsewhere'] });
    case '/admin': res.writeHead(302, { location: '/signin' }); return res.end();
    case '/moved': return html(page('moved', '<script>location.replace("/signin")</script>'));
    case '/signin': return html(page('signin'));
    case '/guarded': return html(page('guarded', '<script type="module">setTimeout(() => history.replaceState(null, "", "/guest"), 300)</script>'));
    case '/languages': return html(page(req.headers['accept-language'] ?? 'none'));
    default: res.writeHead(404); return res.end('no ' + req.url);
  }
});
server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.on('error', () => {});
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  const cookie = Buffer.from(req.headers.cookie ?? 'none');
  socket.write(Buffer.concat([Buffer.from([0x81, cookie.length]), cookie]));
});
server.listen(${PORT}, '127.0.0.1');
`;

let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot, { previewTtlMs: PREVIEW_TTL_MS });
const profile = path.join(SCRATCH, "profiles", "preview-pages");
fs.rmSync(profile, { recursive: true, force: true });
const browser = await profileContext(profile);
try {
  const page = await browser.context.newPage();
  await page.goto(`${server.origin}/?preview=on&project=${PROJECT}`);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  await page.evaluate(
    (text) =>
      window.__kernelJourney.kernel?.workbench?.writeFile("/workspace/server.cjs", new TextEncoder().encode(text)),
    SERVER
  );
  await type(page, "node /workspace/server.cjs");
  const frame = await paneFrame(page);
  const address = page.locator('input[aria-label="미리보기 주소"]');
  const visit = async (target: string): Promise<void> => {
    await address.fill(target);
    await address.press("Enter");
  };
  /** Waits until the frame shows `pathname` with `text` in its body. */
  const shows = (pathname: string, text: string, selector = "body"): Promise<unknown> =>
    frame
      .waitForFunction(
        ([at, expected, where]) =>
          location.pathname === at && document.querySelector(where)?.textContent?.trim() === expected,
        [pathname, text, selector] as const,
        { polling: 50, timeout: 15_000 }
      )
      .catch(async (error: unknown) => {
        throw new Error(
          `the pane never showed ${JSON.stringify(text)} at ${pathname}: ${frame.url()} ${await frame.evaluate(() => document.body.innerText.slice(0, 300)).catch(String)}`,
          { cause: error }
        );
      });
  /** The preview client runs in the frame's page: only it opens a WebSocket to the guest. */
  const socketOpens = (): Promise<string> =>
    frame.evaluate(
      () =>
        new Promise<string>((resolve) => {
          const socket = new WebSocket(`ws://${location.host}/socket`);
          socket.onopen = () => resolve("open");
          socket.onerror = () => resolve("error");
          setTimeout(() => resolve("still connecting"), 10_000);
        })
    );

  await shows("/", "home", "#t");
  await page.waitForTimeout(PREVIEW_TTL_MS + 1_000);
  const origin = new URL(frame.url()).origin;
  assert.equal(
    (await browser.context.request.get(`${origin}/__vk_preview/client.js`)).status(),
    410,
    "the preview origin's server no longer answers"
  );
  await frame.evaluate(() => location.assign("/two"));
  await shows("/two", "two", "#t");
  assert.equal(
    await socketOpens(),
    "open",
    "a page loaded after the binding expired reaches the guest's WebSocket server"
  );
  await page.waitForFunction(
    () => (document.querySelector('input[aria-label="미리보기 주소"]') as HTMLInputElement | null)?.value === "/two",
    undefined,
    { timeout: 10_000 }
  );
  check(
    "a page loaded after the preview's signed origin expired still gets the preview client: its WebSocket opens and the address bar follows"
  );

  await visit("/stream");
  await frame.waitForSelector("#shell", { timeout: 10_000 });
  assert.equal(await frame.locator("#late").count(), 0);
  await frame.evaluate(async () => (await fetch("/finish")).text());
  await frame.waitForSelector("#late", { timeout: 10_000 });
  await visit("/euc-kr");
  await shows("/euc-kr", "가", "#t");
  assert.equal(await socketOpens(), "open");
  check("a page the guest streams shows its start before the guest ends it, and a page in EUC-KR reads as sent");

  await visit("/framing");
  await shows("/framing", "framing", "#t");
  assert.equal(await socketOpens(), "open");
  assert.equal(
    await frame.evaluate(async () => (await fetch("/framing")).headers.get("content-security-policy")),
    "default-src 'self';img-src 'none'",
    "the rest of the policy stays"
  );
  await visit("/nonce");
  await shows("/nonce", "nonce", "#t");
  assert.equal(
    await frame.evaluate(() => document.cookie),
    "seen=1",
    "the page's own script wrote to the preview's cookies"
  );
  assert.equal(await socketOpens(), "open");
  check(
    "pages that forbid framing (X-Frame-Options, frame-ancestors) show in the pane, and a nonce policy lets the preview's scripts run"
  );

  await visit("/");
  await shows("/", "home", "#t");
  await visit("/json");
  await shows("/json", '{"ok":true}');
  await page.getByRole("button", { name: "미리보기 뒤로" }).click();
  await shows("/", "home", "#t");
  await visit("/text");
  await shows("/text", "just text");
  await frame.evaluate(() => Reflect.set(globalThis, "__beforeReload", true));
  await page.getByRole("button", { name: "미리보기 새로고침" }).click();
  await frame.waitForFunction(() => Reflect.get(globalThis, "__beforeReload") === undefined, undefined, {
    polling: 50,
    timeout: 15_000
  });
  await shows("/text", "just text");
  await visit("/two");
  await shows("/two", "two", "#t");
  check("back, reload and the address bar work from a JSON and a plain-text response");

  await visit("/login");
  await shows("/login", "login", "#t");
  const socketCookies = (): Promise<string> =>
    frame.evaluate(
      () =>
        new Promise<string>((resolve) => {
          document.cookie = "page=1; path=/";
          const socket = new WebSocket(`ws://${location.host}/socket`);
          socket.onmessage = (event) => resolve(String(event.data));
          socket.onerror = () => resolve("error");
        })
    );
  assert.match(
    await socketCookies(),
    /^(seen=1; )?sid=s1; theme=dark; page=1$/u,
    "the handshake carries the cookies a fetch would: HttpOnly and Strict ones, one the page just wrote, none of another path"
  );
  check("a WebSocket handshake carries the preview's cookies");

  const back = page.getByRole("button", { name: "미리보기 뒤로" });
  const addressShows = (value: string): Promise<unknown> =>
    page.waitForFunction(
      (expected) =>
        (document.querySelector('input[aria-label="미리보기 주소"]') as HTMLInputElement | null)?.value === expected,
      value,
      { timeout: 10_000 }
    );
  await visit("/two");
  await shows("/two", "two", "#t");
  await visit("/admin");
  await shows("/signin", "signin", "#t");
  await addressShows("/signin");
  await back.click();
  await shows("/two", "two", "#t");
  await visit("/guarded");
  await addressShows("/guest");
  await back.click();
  await shows("/two", "two", "#t");
  await frame.evaluate(() => location.assign("/signin"));
  await shows("/signin", "signin", "#t");
  // The page shows a moment before the pane hears of it, and back goes from where the pane knows it is.
  await addressShows("/signin");
  await back.click();
  await shows("/two", "two", "#t");
  check(
    "back passes over an address that redirected, by the server or by history.replaceState, and still returns from a link"
  );

  // While the guest still streams a page, the pane already has it in its history.
  await frame.evaluate(() => location.assign("/stream"));
  await frame.waitForSelector("#shell", { timeout: 10_000 });
  await addressShows("/stream");
  await back.click();
  await shows("/two", "two", "#t");
  await visit("/stream");
  await frame.waitForSelector("#shell", { timeout: 10_000 });
  await frame.evaluate(() => location.assign("/signin"));
  await shows("/signin", "signin", "#t");
  await addressShows("/signin");
  await back.click();
  await frame.waitForSelector("#shell", { timeout: 15_000 });
  assert.equal(await frame.evaluate(() => location.pathname), "/stream");
  await visit("/two");
  await shows("/two", "two", "#t");
  // A page that redirects itself as it starts is passed over, though the pane heard of it.
  await visit("/moved");
  await shows("/signin", "signin", "#t");
  await addressShows("/signin");
  await back.click();
  await shows("/two", "two", "#t");
  check("back returns to and from a page the guest still streams, and passes over one whose script redirects at once");

  await visit("/languages");
  await frame.waitForFunction(
    () => location.pathname === "/languages" && document.querySelector("#t") !== null,
    undefined,
    { timeout: 15_000 }
  );
  const languages = await frame.evaluate(() => navigator.languages.join());
  const sent = (await frame.textContent("#t")) ?? "";
  assert.equal(
    sent
      .split(",")
      .map((part) => part.split(";")[0])
      .join(),
    languages,
    `the guest hears the browser's languages in order, not ${sent}`
  );
  assert.equal(
    await frame.evaluate(
      async () =>
        /<h1 id="t">(.*?)</u.exec(
          await (await fetch("/languages", { headers: { "accept-language": "fr" } })).text()
        )?.[1]
    ),
    "fr",
    "a page's own Accept-Language stays"
  );
  check(`the guest hears the browser's languages (${sent})`);

  const opened = browser.context.waitForEvent("page");
  await page.getByRole("button", { name: "미리보기를 새 탭에서 열기" }).click();
  const popup = await opened;
  const popupFrame = await (await popup.waitForSelector("iframe", { timeout: 30_000 })).contentFrame();
  assert.ok(popupFrame !== null);
  for (const target of ["/", "/framing"]) {
    await popupFrame.waitForSelector("#t", { timeout: 30_000 });
    if (target !== "/") await popupFrame.evaluate((to) => location.assign(to), target);
    await popupFrame.waitForFunction(
      (at) => location.pathname === at && document.querySelector("#t") !== null,
      target,
      { timeout: 30_000 }
    );
    assert.equal(
      await popupFrame.evaluate(
        () =>
          new Promise<string>((resolve) => {
            const socket = new WebSocket(`ws://${location.host}/socket`);
            socket.onopen = () => resolve("open");
            socket.onerror = () => resolve("error");
            setTimeout(() => resolve("still connecting"), 10_000);
          })
      ),
      "open"
    );
  }
  await popup.close();
  await shows("/languages", sent, "#t");
  check(
    "the pop-out window shows the server, a page that forbids framing too, reaches its WebSocket, and leaves the pane where it was"
  );
} finally {
  await browser.close();
  await server.close();
}
console.log(`kernel preview pages browser test ok (${checks} checks)`);
