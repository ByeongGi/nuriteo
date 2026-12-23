import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";
import type { Frame, Page } from "@playwright/test";
import { build } from "esbuild";
import { monacoFilePaths } from "../studio/editor-esbuild-plugins.ts";

import type { NuriteoVM } from "@nuriteo/embed-sdk";

/** What the embedding page holds: the SDK bundle's global and the handles the steps keep. */
interface Embedding {
  readonly NuriteoEmbed: typeof import("@nuriteo/embed-sdk");
  embedVm: NuriteoVM;
  lazyVm: NuriteoVM;
}

/**
 * A page on another site embeds a published example with @nuriteo/embed-sdk and drives it over
 * postMessage: the production server, a stub Core API, and Chromium.
 */

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repositoryRoot = path.resolve(webRoot, "../..");
// Next traces from the workspace root, which in a git worktree may sit deeper under standalone/.
const standaloneWeb =
  findStandaloneWeb(path.join(webRoot, ".next/standalone")) ?? path.join(webRoot, ".next/standalone/apps/web");
const serverEntry = path.join(standaloneWeb, "server.js");
const publicId = "ExESEhISEhISEhISEhISEhISEhISEhISEhISEhISEgA";

assert.ok(
  fs.existsSync(serverEntry),
  "Run the production build (pnpm --filter @nuriteo/web build) before this browser check."
);
fs.cpSync(path.join(webRoot, ".next/static"), path.join(standaloneWeb, ".next/static"), {
  force: true,
  recursive: true
});
fs.cpSync(path.join(webRoot, "public"), path.join(standaloneWeb, "public"), { force: true, recursive: true });

const sdkBundle = await build({
  bundle: true,
  plugins: [monacoFilePaths],
  entryPoints: [path.join(repositoryRoot, "packages/embed-sdk/src/index.ts")],
  format: "iife",
  globalName: "NuriteoEmbed",
  platform: "browser",
  target: "es2022",
  write: false
});
const sdkScript = sdkBundle.outputFiles[0]?.text ?? "";

const archive = createPublicArchive([
  {
    path: "index.html",
    data: '<!doctype html><main id="app"></main><script type="module" src="/src/main.js"></script>\n'
  },
  { path: "package.json", data: '{"name":"embedded","private":true,"scripts":{"dev":"vite"}}\n' },
  { path: "src/main.js", data: 'document.querySelector("#app").textContent = "embedded example";\n' }
]);
const archiveDigest = createHash("sha256").update(archive).digest("base64url");

const core = http.createServer((request, response) => {
  const pathname = new URL(request.url ?? "/", "http://core").pathname;
  response.setHeader("x-request-id", "embed-sdk-browser");
  if (
    request.method === "GET" &&
    (pathname === `/api/v1/published-examples/${publicId}` ||
      pathname === `/api/v1/published-examples/${publicId}/versions/3`)
  ) {
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(
      JSON.stringify({
        publicId,
        name: "Embedded Example",
        visibility: "public",
        versionNumber: 3,
        publishedAt: "2026-10-08T00:00:00Z"
      })
    );
    return;
  }
  if (request.method === "GET" && pathname === `/api/v1/published-examples/${publicId}/versions/3/content`) {
    response.writeHead(200, {
      "cache-control": "no-store",
      "content-length": String(archive.byteLength),
      "content-type": "application/vnd.nuriteo.published-project-bundle",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
      etag: `"published-content-v3-${archiveDigest}"`
    });
    response.end(archive);
    return;
  }
  response.writeHead(404).end();
});

// The embedding page lives on another site: "localhost" while the app is "127.0.0.1".
// The runtime needs SharedArrayBuffer, so the embedding page is cross-origin isolated, as the README says.
const isolation = { "cross-origin-embedder-policy": "require-corp", "cross-origin-opener-policy": "same-origin" };
const host = http.createServer((request, response) => {
  if (request.url === "/sdk.js") {
    response.writeHead(200, { ...isolation, "content-type": "text/javascript" }).end(sdkScript);
    return;
  }
  response.writeHead(200, {
    ...(request.url === "/plain" ? {} : isolation),
    "content-type": "text/html; charset=utf-8"
  });
  response.end(
    '<!doctype html><meta charset="utf-8"><title>Docs</title><h1>Docs</h1><div id="editor"></div><div id="lazy"></div><script src="/sdk.js"></script>\n'
  );
});

await listen(core);
await listen(host);
const webPort = await reservePort();
const web = spawn(process.execPath, [serverEntry], {
  cwd: standaloneWeb,
  env: {
    ...process.env,
    HOSTNAME: "127.0.0.1",
    NURITEO_EMBED_ALLOWED_ORIGINS: "",
    NURITEO_INTERNAL_API_URL: `http://127.0.0.1:${(core.address() as AddressInfo).port}`,
    PORT: String(webPort)
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let output = "";
for (const stream of [web.stdout, web.stderr])
  stream.on("data", (chunk: Buffer) => {
    output = `${output}${chunk.toString("utf8")}`.slice(-6_000);
  });

const appOrigin = `http://127.0.0.1:${webPort}`;
const hostOrigin = `http://localhost:${(host.address() as AddressInfo).port}`;
try {
  await ready(appOrigin);
  await checkFramingHeaders();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    if (process.env.EMBED_DEBUG === "1") {
      page.on("console", (message) => console.error(`[console] ${message.type()} ${message.text()}`));
      page.on("requestfailed", (request) =>
        console.error(`[failed] ${request.url()} ${request.failure()?.errorText ?? ""}`)
      );
      page.on("response", (response) => {
        if (response.status() >= 400) console.error(`[http ${response.status()}] ${response.url()}`);
      });
    }
    await page.goto(`${hostOrigin}/`);
    await driveEmbeddedExample(page);
    await otherPagesRefuseFraming(page);
    assert.deepEqual(errors, [], "the embedding page saw no errors");
    await page.close();
    // A page of its own: the first embed's running project would share the frame's renderer process.
    const lazyPage = await browser.newPage();
    await lazyPage.goto(`${hostOrigin}/`);
    await clickToLoadWaits(lazyPage);
    await lazyPage.close();
    await plainPageExplains(await browser.newPage());
  } finally {
    await browser.close();
  }
} catch (error) {
  throw new Error(`embed SDK browser check failed; server output: ${output}`, { cause: error });
} finally {
  web.kill("SIGTERM");
  await new Promise<void>((resolve) => core.close(() => resolve()));
  await new Promise<void>((resolve) => host.close(() => resolve()));
}
console.log("embed SDK browser check ok (cross-site iframe, URL options, postMessage control, framing policy)");

async function checkFramingHeaders(): Promise<void> {
  const embed = await fetch(`${appOrigin}/embed/examples/${publicId}`);
  assert.equal(embed.status, 200);
  assert.equal(embed.headers.get("content-security-policy"), "frame-ancestors *");
  assert.equal(embed.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.equal(embed.headers.get("x-frame-options"), null);
  const page = await fetch(`${appOrigin}/examples/${publicId}`);
  assert.equal(page.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.equal(page.headers.get("content-security-policy"), "frame-ancestors 'self'");
}

async function driveEmbeddedExample(page: Page): Promise<void> {
  const connected = await page.evaluate(
    async ({ origin, id }) => {
      const embedding = globalThis as unknown as Embedding;
      const vm = await embedding.NuriteoEmbed.embedProject(
        "editor",
        { example: id },
        {
          origin,
          openFile: ["src/main.js", "index.html"],
          view: "editor",
          terminal: false,
          theme: "dark",
          height: 640
        }
      );
      embedding.embedVm = vm;
      return { capabilities: vm.capabilities, writable: vm.writable };
    },
    { origin: appOrigin, id: publicId }
  );
  assert.equal(connected.writable, true);
  assert.deepEqual([...connected.capabilities].sort(), [
    "applyFsDiff",
    "editor.openFile",
    "getFsSnapshot",
    "handshake",
    "preview.getUrl",
    "setView"
  ]);

  const frame = await embedFrame(page, "/embed/examples/");
  assert.match(frame.url(), /\?file=src%2Fmain\.js%2Cindex\.html&view=editor&terminal=0&theme=dark$/u);
  assert.equal(
    await frame.locator("html").getAttribute("data-theme-mode"),
    "dark",
    "theme=dark wins over the viewer's setting"
  );

  // The snapshot answers once the project has loaded in the frame.
  const snapshot = await poll(page, "getFsSnapshot").catch(async (error: unknown) => {
    throw new Error(
      `frame shows: ${await frame
        .locator("body")
        .innerText()
        .catch(() => "")}`,
      { cause: error }
    );
  });
  assert.deepEqual(Object.keys(snapshot).sort(), ["index.html", "package.json", "src/main.js"]);
  assert.match(snapshot["src/main.js"] ?? "", /embedded example/u);

  // ?file=a,b opened both as tabs, the first one showing; view=editor hid the preview.
  await frame.getByRole("button", { name: "미리보기 패널" }).and(frame.locator("[aria-pressed=false]")).waitFor();
  await frame.getByText("main.js", { exact: true }).first().waitFor();
  await frame.getByText("index.html", { exact: true }).first().waitFor();
  await frame.getByText("저장되지 않는 사본").waitFor();
  assert.equal(
    await frame.getByRole("button", { name: "서버에 저장" }).count(),
    0,
    "a published example has nothing to save"
  );

  await page.evaluate(() =>
    (globalThis as unknown as Embedding).embedVm.applyFsDiff({
      create: { "src/answer.js": "export const answer = 42;\n", "index.html": "<!doctype html><p>changed</p>\n" },
      destroy: ["package.json"]
    })
  );
  const changed = await page.evaluate(() => (globalThis as unknown as Embedding).embedVm.getFsSnapshot());
  assert.deepEqual(Object.keys(changed).sort(), ["index.html", "src/answer.js", "src/main.js"]);
  assert.equal(changed["index.html"], "<!doctype html><p>changed</p>\n");

  await page.evaluate(() => (globalThis as unknown as Embedding).embedVm.editor.openFile("src/answer.js"));
  await frame.locator(".monaco-editor").getByText("answer = 42").waitFor();

  await page.evaluate(() => (globalThis as unknown as Embedding).embedVm.setView("preview"));
  await frame.getByRole("button", { name: "편집기" }).and(frame.locator("[aria-pressed=false]")).waitFor();
  await frame.getByRole("button", { name: "미리보기 패널" }).and(frame.locator("[aria-pressed=true]")).waitFor();
  await page.evaluate(() => (globalThis as unknown as Embedding).embedVm.setView("both"));
  await frame.getByRole("button", { name: "편집기" }).and(frame.locator("[aria-pressed=true]")).waitFor();

  // This server has no preview domain, so there is no preview URL to report.
  assert.equal(await page.evaluate(() => (globalThis as unknown as Embedding).embedVm.preview.getUrl()), null);

  const failures = await page.evaluate(async () => {
    const codes: string[] = [];
    for (const attempt of [
      () => (globalThis as unknown as Embedding).embedVm.editor.openFile("missing.js"),
      () => (globalThis as unknown as Embedding).embedVm.applyFsDiff({ create: { "../escape.js": "" } }),
      () => (globalThis as unknown as Embedding).embedVm.setView("sideways" as "both")
    ]) {
      try {
        await attempt();
        codes.push("resolved");
      } catch (error) {
        codes.push((error as { code?: string }).code ?? "unknown");
      }
    }
    return codes;
  });
  assert.deepEqual(failures, ["NOT_FOUND", "BAD_REQUEST", "BAD_REQUEST"]);
}

async function clickToLoadWaits(page: Page): Promise<void> {
  const notReady = await page
    .evaluate(
      async ({ origin, id }) => {
        const embedding = globalThis as unknown as Embedding;
        const lazy = await embedding.NuriteoEmbed.embedProject(
          "lazy",
          { example: id, version: 3 },
          { origin, clickToLoad: true }
        );
        embedding.lazyVm = lazy;
        try {
          await lazy.getFsSnapshot();
          return "resolved";
        } catch (error) {
          return (error as { code?: string }).code ?? "unknown";
        }
      },
      { origin: appOrigin, id: publicId }
    )
    .catch(async (error: unknown) => {
      const frame = page.frames().find((candidate) => candidate.url().includes("/versions/3"));
      throw new Error(
        `frame ${frame?.url()} shows: ${await frame
          ?.locator("body")
          .innerText()
          .catch(() => "")}`,
        { cause: error }
      );
    });
  assert.equal(notReady, "NOT_READY", "nothing runs before the viewer clicks");
  const frame = await embedFrame(page, "/versions/3");
  await frame.getByRole("button", { name: "프로젝트 불러오기" }).click();
  const snapshot = await poll(page, "lazy");
  assert.ok("src/main.js" in snapshot);
}

async function otherPagesRefuseFraming(page: Page): Promise<void> {
  // The example's own page is not an embed: the browser must refuse to show it in another site's frame.
  await page.evaluate((src) => {
    const frame = document.createElement("iframe");
    frame.id = "refused";
    frame.src = src;
    document.body.append(frame);
  }, `${appOrigin}/examples/${publicId}`);
  await page.waitForTimeout(1_500);
  const refused = page
    .frames()
    .find((frame) => frame.url().includes(`/examples/${publicId}`) && !frame.url().includes("/embed/"));
  const rendered =
    refused === undefined
      ? ""
      : await refused
          .locator("body")
          .innerText()
          .catch(() => "");
  assert.doesNotMatch(rendered, /Embedded Example/u, "a non-embed page never renders inside another site");
}

async function plainPageExplains(page: Page): Promise<void> {
  await page.goto(`${hostOrigin}/plain`);
  const capabilities = await page.evaluate(
    async ({ origin, id }) => {
      const embedding = globalThis as unknown as Embedding;
      const vm = await embedding.NuriteoEmbed.embedProject("editor", { example: id }, { origin });
      return vm.capabilities;
    },
    { origin: appOrigin, id: publicId }
  );
  assert.deepEqual(capabilities, ["handshake"], "the SDK still connects and learns that nothing runs");
  const frame = await embedFrame(page, "/embed/examples/");
  await frame.getByText("Cross-Origin-Embedder-Policy", { exact: false }).waitFor();
  await page.close();
}

async function embedFrame(page: Page, urlPart: string): Promise<Frame> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const frame = page.frames().find((candidate) => candidate.url().includes(urlPart));
    if (frame !== undefined) return frame;
    await page.waitForTimeout(50);
  }
  throw new Error(`no frame at ${urlPart}`);
}

async function poll(page: Page, target: "getFsSnapshot" | "lazy"): Promise<Record<string, string>> {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const result = await page.evaluate(async (name) => {
      const embedding = globalThis as unknown as Embedding;
      const handle = name === "lazy" ? embedding.lazyVm : embedding.embedVm;
      try {
        return { snapshot: await handle?.getFsSnapshot() };
      } catch (error) {
        return { code: (error as { code?: string }).code ?? "unknown" };
      }
    }, target);
    if ("snapshot" in result && result.snapshot !== undefined) return { ...result.snapshot };
    assert.equal(result.code, "NOT_READY", "only a loading project may refuse the snapshot");
    await page.waitForTimeout(250);
  }
  throw new Error("the embedded project never loaded");
}

interface ArchiveFile {
  readonly data: string;
  readonly path: string;
}

function createPublicArchive(files: readonly ArchiveFile[]): Buffer {
  const manifestFiles = files.map((file) => {
    const data = Buffer.from(file.data);
    return {
      path: file.path,
      kind: "text",
      mode: "0644",
      sizeBytes: data.byteLength,
      sha256: createHash("sha256").update(data).digest("hex")
    };
  });
  const manifest = Buffer.from(
    `${JSON.stringify({
      format: "nuriteo-published-bundle-v1",
      schemaVersion: 1,
      fileCount: files.length,
      logicalBytes: files.reduce((total, file) => total + Buffer.byteLength(file.data), 0),
      files: manifestFiles
    })}\n`
  );
  const chunks = [tarEntry("manifest.json", manifest, 0o644, "0")];
  files.forEach((file, index) => {
    const sequence = index.toString().padStart(8, "0");
    chunks.push(tarEntry(`PaxHeaders/${sequence}`, pax(`files/${file.path}`), 0o644, "x"));
    chunks.push(tarEntry(`files/${sequence}`, Buffer.from(file.data), 0o644, "0"));
  });
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function tarEntry(name: string, content: Buffer, mode: number, type: "0" | "x"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, content.byteLength);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  header.write("ustar\0", 257);
  header.write("00", 263);
  const checksum = [...header]
    .reduce((sum, byte) => sum + byte, 0)
    .toString(8)
    .padStart(6, "0");
  header.write(checksum, 148);
  header[154] = 0;
  header[155] = 0x20;
  return Buffer.concat([header, content, Buffer.alloc(Math.ceil(content.byteLength / 512) * 512 - content.byteLength)]);
}

function pax(pathname: string): Buffer {
  let size = Buffer.byteLength(`path=${pathname}\n`) + 2;
  while (true) {
    const record = Buffer.from(`${size} path=${pathname}\n`);
    if (record.byteLength === size) return record;
    size = record.byteLength;
  }
}

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  target.write(value.toString(8).padStart(length - 1, "0"), offset);
  target[offset + length - 1] = 0;
}

function findStandaloneWeb(root: string): string | undefined {
  const direct = path.join(root, "apps/web");
  if (fs.existsSync(path.join(direct, "server.js"))) return direct;
  if (!fs.existsSync(root)) return undefined;
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: false }) as string[]) {
    if (entry.endsWith(`apps${path.sep}web${path.sep}server.js`) && !entry.includes("node_modules"))
      return path.join(root, path.dirname(entry));
  }
  return undefined;
}

function listen(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
}

async function reservePort(): Promise<number> {
  const server = http.createServer();
  await listen(server);
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function ready(origin: string): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${origin}/embed/examples/${publicId}`);
      if (response.status === 200) return;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("the web server did not start");
}
