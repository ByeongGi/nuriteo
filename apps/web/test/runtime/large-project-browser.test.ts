/**
 * Opens a saved Project of about 2,000 files and 100 MiB in the production
 * Studio, edits one file and saves it back, and reports how long the open
 * took and how much memory the page held (issue #37). The Core API is a
 * local fake that serves the bundle and accepts a multipart relay Save.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

import { validateProjectBundleV1Projection } from "../../src/bundles/project-bundle-v1-validation.ts";
import { writeValidatedProjectBundleV1 } from "../../src/bundles/project-bundle-v1.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const standaloneWeb = findStandaloneWeb(path.join(webRoot, ".next/standalone"));
const serverEntry = path.join(standaloneWeb, "server.js");
const userId = "0199ee6c-c777-7000-8000-00000000f001";
const scopeId = "0199ee6c-c777-7000-8000-00000000f002";
const projectId = "0199ee6c-c777-7000-8000-00000000f003";
const bundleId = "0199ee6c-c777-7000-8000-00000000f004";
const sessionId = "0199ee6c-c777-7000-8000-00000000f005";
const saveSessionId = "0199ee6c-c777-7000-8000-00000000f006";
const savedBundleId = "0199ee6c-c777-7000-8000-00000000f007";
const csrf = `nrt_csrf_${"l".repeat(43)}`;
const now = "2026-12-21T00:00:00.000Z";
const FILE_COUNT = Number(process.env.NURITEO_LARGE_PROJECT_FILES ?? 2_000);
const TARGET_BYTES = Number(process.env.NURITEO_LARGE_PROJECT_BYTES ?? 100 * 1024 * 1024);
const EDIT_MARKER = "edited in a 2,000-file Project";

const files = largeProjectFiles();
const logicalBytes = files.reduce((total, file) => total + file.bytes.byteLength, 0);
const archive = await writeValidatedProjectBundleV1(
  validateProjectBundleV1Projection({ projectId, storageScopeId: scopeId, files })
);
const checksum = createHash("sha256").update(archive.bytes).digest("base64url");
const etag = `"content-v7-${checksum}"`;
const projectPath = `/api/v1/workspaces/users/${userId}/projects/${projectId}`;
const downloadPath = `${projectPath}/content/${bundleId}`;
const savePath = `${projectPath}/save-sessions`;
const requests: string[] = [];
const uploadedParts = new Map<number, Buffer>();
let saveRequest:
  | {
      physicalBytes: number;
      logicalBytes: number;
      fileCount: number;
      sha256: string;
      parts: { partNumber: number; expectedBytes: number; sha256: string }[];
    }
  | undefined;
let projectVersion = 7;

assert.ok(
  fs.existsSync(serverEntry),
  "Run the production build (pnpm --filter @nuriteo/web build) before this browser check."
);
fs.cpSync(path.join(webRoot, ".next/static"), path.join(standaloneWeb, ".next/static"), {
  force: true,
  recursive: true
});
fs.cpSync(path.join(webRoot, "public/runtime"), path.join(standaloneWeb, "public/runtime"), {
  force: true,
  recursive: true
});

const coreFailures: string[] = [];
const core = http.createServer((request, response) => {
  handleCore(request, response).catch((error: unknown) => {
    coreFailures.push(String(error));
    if (!response.headersSent) problem(response, 500);
  });
});

async function handleCore(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
  const requestPath = request.url ?? "/";
  requests.push(`${request.method} ${requestPath}`);
  response.setHeader("cache-control", "private, no-store");
  response.setHeader("x-request-id", "large-project-browser");
  if (!request.headers.cookie?.includes("nuriteo_dev_session=large")) return problem(response, 401);
  if (request.method === "GET" && requestPath === "/api/v1/me")
    return json(response, {
      user: { id: userId, email: "large@example.test", display_name: "Large User", is_instance_admin: false },
      session: {
        id: sessionId,
        last_seen_at: now,
        idle_expires_at: "2026-12-21T01:00:00.000Z",
        absolute_expires_at: "2026-12-22T00:00:00.000Z"
      }
    });
  if (request.method === "GET" && requestPath === "/api/v1/me/workspaces")
    return json(response, {
      workspaces: [{ ownerType: "user", ownerId: userId, displayLabel: "Large Personal", storageScopeId: scopeId }]
    });
  if (request.method === "GET" && requestPath === "/api/v1/mfa")
    return json(response, {
      localAccount: true,
      enrolled: false,
      pendingEnrollment: false,
      recoveryCodesRemaining: 0,
      policyMode: "off",
      gracePeriodDays: 7,
      required: false,
      deadlineAt: null,
      restricted: false,
      notificationState: "none"
    });
  const collection = `/api/v1/workspaces/users/${userId}/projects`;
  if (request.method === "GET" && requestPath.startsWith(`${collection}?`))
    return json(response, { items: [project()], nextCursor: null });
  if (request.method === "GET" && requestPath === projectPath) {
    response.setHeader("etag", `"project-v${projectVersion}"`);
    return json(response, project());
  }
  if (request.method === "GET" && requestPath === `${projectPath}/content`) {
    response.setHeader("etag", etag);
    return json(response, {
      projectId,
      projectVersion: 7,
      bundleId,
      etag,
      checksumAlgorithm: "sha-256",
      checksum,
      physicalBytes: archive.bytes.byteLength,
      logicalBytes: archive.manifest.logicalBytes,
      fileCount: archive.manifest.fileCount,
      format: "project-bundle-v1",
      downloadUrl: downloadPath
    });
  }
  if (request.method === "GET" && requestPath === downloadPath) {
    assert.equal(request.headers["if-match"], etag);
    response.statusCode = 200;
    response.setHeader("content-disposition", 'attachment; filename="nuriteo-project-bundle.tar"');
    response.setHeader("content-length", String(archive.bytes.byteLength));
    response.setHeader("content-type", "application/octet-stream");
    response.setHeader("etag", etag);
    response.setHeader("x-content-type-options", "nosniff");
    response.end(Buffer.from(archive.bytes));
    return;
  }
  if (request.method === "POST" && requestPath === savePath) {
    assert.equal(request.headers["if-match"], '"project-v7"');
    saveRequest = JSON.parse((await body(request)).toString("utf8")) as NonNullable<typeof saveRequest>;
    // A bundle up to 64 MiB goes up in one request, a larger one in 16 MiB parts.
    const single = saveRequest.parts.length === 0;
    return json(
      response,
      {
        expiresAt: "2026-12-21T12:00:00Z",
        idempotentRetry: false,
        partCount: single ? 1 : saveRequest.parts.length,
        sessionId: saveSessionId,
        uploadMode: single ? "single" : "multipart",
        upload: single
          ? relayCapability(`${savePath}/${saveSessionId}/upload`, saveRequest.sha256, saveRequest.physicalBytes)
          : null
      },
      201
    );
  }
  if (request.method === "POST" && requestPath === `${savePath}/${saveSessionId}/parts`) {
    const { parts } = JSON.parse((await body(request)).toString("utf8")) as {
      parts: { partNumber: number; expectedBytes: number; sha256: string }[];
    };
    return json(
      response,
      parts.map((part) =>
        relayCapability(`${savePath}/${saveSessionId}/upload/parts/${part.partNumber}`, part.sha256, part.expectedBytes)
      )
    );
  }
  if (request.method === "PUT" && requestPath === `${savePath}/${saveSessionId}/upload`) {
    const bytes = await body(request);
    assert.equal(bytes.byteLength, saveRequest?.physicalBytes);
    uploadedParts.set(1, bytes);
    response.statusCode = 204;
    response.end();
    return;
  }
  const partUpload =
    request.method === "PUT"
      ? new RegExp(`^${savePath}/${saveSessionId}/upload/parts/(\\d+)$`, "u").exec(requestPath)
      : null;
  if (partUpload) {
    const bytes = await body(request);
    const partNumber = Number(partUpload[1]);
    const planned = saveRequest?.parts.find((part) => part.partNumber === partNumber);
    assert.ok(planned, `unplanned part ${partNumber}`);
    assert.equal(bytes.byteLength, planned.expectedBytes);
    assert.equal(createHash("sha256").update(bytes).digest("base64"), planned.sha256);
    uploadedParts.set(partNumber, bytes);
    response.statusCode = 204;
    response.end();
    return;
  }
  if (request.method === "POST" && requestPath === `${savePath}/${saveSessionId}/parts/receipts`) {
    await body(request);
    response.statusCode = 204;
    response.end();
    return;
  }
  if (request.method === "POST" && requestPath === `${savePath}/${saveSessionId}/complete`) {
    await body(request);
    projectVersion = 8;
    response.setHeader("etag", '"project-v8"');
    return json(response, { bundleId: savedBundleId, projectVersion: 8 });
  }
  return problem(response, 404);
}

await listen(core);
const coreAddress = core.address();
assert.ok(coreAddress && typeof coreAddress !== "string");
const standalone = await startWeb(coreAddress.port);
try {
  const browser = await chromium.launch({ headless: true });
  const browserCdp = await browser.newBrowserCDPSession();
  const memory = rendererMemorySampler(browserCdp);
  try {
    const context = await browser.newContext();
    await context.addCookies([
      { name: "nuriteo_dev_session", value: "large", url: standalone.origin },
      { name: "nuriteo_dev_csrf", value: csrf, url: standalone.origin }
    ]);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => {
      // Monaco's leak monitor reports an emitter with many listeners; the Studio keeps up to
      // PROJECT_TYPESCRIPT_MODEL_LIMIT TypeScript models, each listening to the language service.
      if (!error.message.includes("potential listener LEAK detected")) errors.push(error.message);
    });
    const cdp = await context.newCDPSession(page);
    // NURITEO_LARGE_PROJECT_PROFILE=<dir> writes CPU profiles of the open and of the Save there.
    const profileDir = process.env.NURITEO_LARGE_PROJECT_PROFILE;
    if (profileDir !== undefined) {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 1_000 });
      await cdp.send("Profiler.start");
    }
    const started = Date.now();
    await page.goto(`${standalone.origin}/projects/${projectId}/studio?workspace=${scopeId}`, {
      waitUntil: "domcontentloaded"
    });
    try {
      await page.getByText("이 브라우저에 서버 저장본 v7을 준비했습니다.").waitFor({ timeout: 180_000 });
    } catch (error) {
      const visibleText = (await page.locator("body").innerText()).slice(0, 4_096);
      throw new Error(
        `The large Project did not open.\nRequests:\n${requests.slice(-20).join("\n")}\nPage:\n${visibleText}`,
        { cause: error }
      );
    }
    const openMs = Date.now() - started;
    if (profileDir !== undefined) {
      fs.writeFileSync(
        path.join(profileDir, "open.cpuprofile"),
        JSON.stringify((await cdp.send("Profiler.stop")).profile)
      );
      await cdp.send("Profiler.start");
    }
    const openPeakRss = memory.takePeak();
    await page.waitForTimeout(2_000);
    const openRss = await memory.sample();
    const openHeap = await pageHeap(cdp);

    const skipTour = page.getByRole("button", { name: "건너뛰기", exact: true });
    if (await skipTour.isVisible()) await skipTour.click();
    const projectFiles = page.getByRole("navigation", { name: "프로젝트 파일" });
    await projectFiles.getByRole("button", { name: "main.tsx", exact: true }).click();
    const lines = page.locator(".monaco-editor .view-lines");
    await lines.waitFor();
    // Monaco reads keys through an EditContext on .native-edit-context where Chrome has one.
    const input = page.locator(".monaco-editor .native-edit-context").first();
    await ((await input.count()) > 0 ? input : page.locator(".monaco-editor textarea").first()).focus();
    await page.keyboard.press("ControlOrMeta+End");
    const editStarted = Date.now();
    await page.keyboard.type(`// ${EDIT_MARKER}\n`);
    // The Save hashes and packs the whole Project; a Playwright click would wait on the busy page.
    await page
      .getByRole("button", { name: "서버에 저장", exact: true })
      .evaluate((button: HTMLButtonElement) => button.click());
    try {
      await page.getByText("서버 저장 v8 완료 · 로컬 초안과 일치", { exact: true }).waitFor({ timeout: 180_000 });
    } catch (error) {
      const visibleText = (await page.locator("body").innerText()).slice(0, 4_096);
      throw new Error(
        `The large Project did not save.\nCore failures:\n${coreFailures.join("\n")}\nRequests:\n${requests.slice(-20).join("\n")}\nPage:\n${visibleText}`,
        { cause: error }
      );
    }
    const saveMs = Date.now() - editStarted;
    const savePeakRss = memory.takePeak();
    if (profileDir !== undefined)
      fs.writeFileSync(
        path.join(profileDir, "save.cpuprofile"),
        JSON.stringify((await cdp.send("Profiler.stop")).profile)
      );
    assert.deepEqual(errors, []);

    assert.ok(saveRequest, "the Studio must create a Save session");
    assert.equal(saveRequest.fileCount, FILE_COUNT);
    assert.equal(uploadedParts.size, Math.max(1, saveRequest.parts.length));
    const uploaded = Buffer.concat(
      [...uploadedParts.entries()].sort(([left], [right]) => left - right).map(([, bytes]) => bytes)
    );
    assert.equal(uploaded.byteLength, saveRequest.physicalBytes);
    assert.ok(uploaded.includes(Buffer.from(EDIT_MARKER)), "the saved bundle must hold the edit");
    assert.ok(uploaded.includes(Buffer.from("files/zz-binary/blob-19.bin")), "the saved bundle must hold every file");

    console.log(
      JSON.stringify({
        files: FILE_COUNT,
        logicalMiB: round(logicalBytes / 1024 / 1024),
        bundleMiB: round(archive.bytes.byteLength / 1024 / 1024),
        openSeconds: round(openMs / 1000),
        rendererRssPeakDuringOpenMiB: round(openPeakRss / 1024 / 1024),
        rendererRssAfterOpenMiB: round(openRss / 1024 / 1024),
        pageJsHeapAfterOpenMiB: round(openHeap.usedSize / 1024 / 1024),
        pageArrayBuffersAfterOpenMiB: round(openHeap.backingStorageSize / 1024 / 1024),
        editAndSaveSeconds: round(saveMs / 1000),
        rendererRssPeakDuringSaveMiB: round(savePeakRss / 1024 / 1024),
        saveParts: Math.max(1, saveRequest.parts.length)
      })
    );
    await context.close();
  } finally {
    memory.stop();
    await browser.close();
  }
} finally {
  await stopChild(standalone.child);
  await new Promise<void>((resolve) => core.close(() => resolve()));
}
console.log(`large Project browser check passed: ${FILE_COUNT} files opened, edited and saved`);

/**
 * About FILE_COUNT files and TARGET_BYTES bytes, shaped like a repository:
 * many small source files in nested folders, some larger generated files
 * and a few binary assets.
 */
function largeProjectFiles() {
  const result: { path: string; kind: "text" | "binary"; executable: boolean; bytes: Uint8Array }[] = [];
  const text = (filePath: string, value: string) =>
    result.push({ path: filePath, kind: "text", executable: false, bytes: new TextEncoder().encode(value) });
  text("package.json", '{"scripts":{"dev":"vite"},"dependencies":{"vite":"6.1.0"}}\n');
  text("src/main.tsx", "document.querySelector('#app')!.textContent = 'large project';\n");
  const binaryCount = 20;
  const binaryBytes = Math.floor((TARGET_BYTES * 0.4) / binaryCount);
  const sourceCount = FILE_COUNT - result.length - binaryCount;
  const sourceBytes = Math.floor((TARGET_BYTES * 0.6) / sourceCount);
  for (let index = 0; index < sourceCount; index += 1) {
    const folder = `packages/pkg-${String(index % 40).padStart(2, "0")}/src/module-${String(Math.floor(index / 40) % 10)}`;
    const line = `export const value${index} = ${JSON.stringify("x".repeat(60))};\n`;
    text(
      `${folder}/file-${String(index).padStart(4, "0")}.ts`,
      line.repeat(Math.max(1, Math.floor(sourceBytes / line.length)))
    );
  }
  for (let index = 0; index < binaryCount; index += 1) {
    const bytes = new Uint8Array(binaryBytes);
    for (let offset = 0; offset < bytes.byteLength; offset += 1) bytes[offset] = (offset * 31 + index) & 0xff;
    bytes[0] = 0xff;
    result.push({ path: `zz-binary/blob-${index}.bin`, kind: "binary", executable: false, bytes });
  }
  assert.equal(result.length, FILE_COUNT);
  return result;
}

/** The page's own heap after a full collection: JS objects and ArrayBuffer contents apart. */
async function pageHeap(
  cdp: import("@playwright/test").CDPSession
): Promise<{ usedSize: number; backingStorageSize: number }> {
  await cdp.send("HeapProfiler.collectGarbage");
  const usage = (await cdp.send("Runtime.getHeapUsage")) as { usedSize: number; backingStorageSize?: number };
  return { usedSize: usage.usedSize, backingStorageSize: usage.backingStorageSize ?? 0 };
}

/**
 * Resident memory of the browser's renderer processes (the Studio page and its workers), sampled
 * every 250 ms so the peak of an open or a Save is seen.
 */
function rendererMemorySampler(cdp: import("@playwright/test").CDPSession) {
  let peak = 0;
  const sample = async (): Promise<number> => {
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    const pids = processInfo.filter((info) => info.type === "renderer").map((info) => String(info.id));
    if (pids.length === 0) return 0;
    const output = execFileSync("ps", ["-o", "rss=", "-p", pids.join(",")], { encoding: "utf8" });
    const bytes = output
      .split("\n")
      .filter(Boolean)
      .reduce((total, line) => total + Number(line.trim()) * 1024, 0);
    peak = Math.max(peak, bytes);
    return bytes;
  };
  const timer = setInterval(() => {
    sample().catch(() => undefined);
  }, 250);
  return {
    sample,
    takePeak(): number {
      const value = peak;
      peak = 0;
      return value;
    },
    stop(): void {
      clearInterval(timer);
    }
  };
}

/** apps/web inside the standalone output; Next nests it deeper when the checkout sits inside another one. */
function findStandaloneWeb(root: string): string {
  const direct = path.join(root, "apps/web");
  if (fs.existsSync(path.join(direct, "server.js")) || !fs.existsSync(root)) return direct;
  const found = fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .find((entry) => entry.endsWith(`apps${path.sep}web${path.sep}server.js`) && !entry.includes("node_modules"));
  return found === undefined ? direct : path.dirname(path.join(root, found));
}

function relayCapability(capabilityPath: string, sha256: string, expectedBytes: number) {
  return {
    transport: "relay",
    method: "PUT",
    path: capabilityPath,
    headers: [
      { name: "content-type", value: "application/vnd.nuriteo.project-bundle" },
      { name: "x-nuriteo-content-sha256", value: sha256 }
    ],
    expectedBytes
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
function project() {
  return {
    id: projectId,
    ownerType: "user",
    ownerId: userId,
    storageScopeId: scopeId,
    templateId: "vite-react",
    slug: "large-project",
    name: "Large Project",
    state: "active",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    version: projectVersion
  };
}
async function body(request: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}
function json(response: http.ServerResponse, value: unknown, status = 200) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(value));
}
function problem(response: http.ServerResponse, status: number) {
  response.statusCode = status;
  response.setHeader("content-type", "application/problem+json");
  response.end(
    JSON.stringify({
      type: "about:blank",
      title: "Rejected",
      status,
      detail: "Rejected.",
      instance: "/api/v1",
      code: "REJECTED",
      request_id: "large-project-browser",
      errors: []
    })
  );
}
async function listen(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}
async function reservePort(): Promise<number> {
  const server = http.createServer();
  await listen(server);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
async function startWeb(corePort: number) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await reservePort();
    const origin = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [serverEntry], {
      cwd: standaloneWeb,
      env: {
        ...process.env,
        HOSTNAME: "127.0.0.1",
        NURITEO_INTERNAL_API_URL: `http://127.0.0.1:${corePort}`,
        PORT: String(port)
      },
      stdio: "ignore"
    });
    try {
      await ready(origin, child);
      return { child, origin };
    } catch {
      await stopChild(child);
    }
  }
  throw new Error("standalone Web did not bind after bounded retries");
}
async function ready(origin: string, child: ReturnType<typeof spawn>) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("standalone exited");
    try {
      const response = await fetch(`${origin}/sign-in`, { redirect: "manual" });
      if (response.status < 500) return;
    } catch {
      /* starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("standalone readiness timed out");
}
async function stopChild(child: ReturnType<typeof spawn>) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = new Promise<boolean>((resolve) => child.once("exit", () => resolve(true)));
  if (await Promise.race([exited, new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000))])) return;
  child.kill("SIGKILL");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_000))]);
}
