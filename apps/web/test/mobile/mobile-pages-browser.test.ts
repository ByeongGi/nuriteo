// Key pages at phone width do not scroll sideways: sign-in, the workspace project list, project
// settings, account settings and help. Runs the standalone build against a stub Core in Chromium
// (Pixel 7 and a 375px touch phone) and WebKit (iPhone 15). Needs `pnpm --filter @nuriteo/web build`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, devices, webkit } from "@playwright/test";
import type { Browser, BrowserContextOptions, Page } from "@playwright/test";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const nextDirectory = process.env.NURITEO_NEXT_DIST_DIR ?? ".next";
// A checkout nested in another repository (a git worktree) traces from the outer root, so the
// standalone app sits deeper; find it rather than assume the usual place.
const standaloneWeb =
  findStandaloneWeb(path.join(webRoot, nextDirectory, "standalone")) ??
  path.join(webRoot, nextDirectory, "standalone/apps/web");
const serverEntry = path.join(standaloneWeb, "server.js");
const userId = "0199ee6c-c777-7000-8000-00000000d001";
const projectId = "0199ee6c-c777-7000-8000-00000000d201";
const csrf = `nrt_csrf_${"m".repeat(43)}`;
const now = "2026-12-01T00:00:00.000Z";

assert.ok(fs.existsSync(serverEntry), "Run the production build before this browser check.");
fs.cpSync(path.join(webRoot, nextDirectory, "static"), path.join(standaloneWeb, ".next/static"), {
  force: true,
  recursive: true
});

const project = {
  archivedAt: null,
  createdAt: now,
  id: projectId,
  name: "모바일에서 보는 아주 긴 이름의 프로젝트 — 375px 화면 넘침 확인용",
  ownerId: userId,
  ownerType: "user",
  slug: "mobile-overflow-check-with-a-very-long-slug-name",
  state: "active",
  storageScopeId: userId,
  templateId: "vite-react",
  updatedAt: now,
  version: 1
};
const unknownRequests = new Set<string>();

const core = http.createServer((request, response) => {
  const requestPath = request.url ?? "/";
  const pathname = new URL(requestPath, "http://core").pathname;
  response.setHeader("cache-control", "no-store");
  if (!request.headers.cookie?.includes("nuriteo_dev_session=user"))
    return problem(response, 401, "AUTHENTICATION_REQUIRED");
  if (pathname === "/api/v1/me")
    return json(response, {
      user: { id: userId, email: "mobile@example.test", display_name: "Mobile User", is_instance_admin: false },
      session: {
        id: "0199ee6c-c777-7000-8000-00000000d011",
        last_seen_at: now,
        idle_expires_at: "2026-12-01T01:00:00.000Z",
        absolute_expires_at: "2026-12-02T00:00:00.000Z"
      }
    });
  if (pathname === "/api/v1/mfa")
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
  if (pathname.startsWith("/api/v1/notifications"))
    return json(response, { items: [], nextCursor: null, unreadCount: 0 });
  if (pathname === "/api/v1/maintenance") return json(response, { readOnly: false, phase: "idle" });
  if (pathname === "/api/v1/me/workspaces")
    return json(response, {
      workspaces: [{ ownerType: "user", ownerId: userId, displayLabel: "Mobile Personal", storageScopeId: userId }]
    });
  const collection = `/api/v1/workspaces/users/${userId}/projects`;
  if (pathname === collection) return json(response, { items: [project], nextCursor: null });
  if (pathname === `${collection}/${projectId}`) {
    response.setHeader("etag", '"project-v1"');
    return json(response, project);
  }
  unknownRequests.add(`${request.method} ${pathname}`);
  return problem(response, 404, "NOT_FOUND");
});
await listen(core);
const corePort = (core.address() as { port: number }).port;
const web = await startWeb(corePort);

const PAGES = [
  { path: "/sign-in", signedIn: false, ready: "form" },
  { path: `/workspaces/${userId}/projects?state=active`, signedIn: true, ready: "main" },
  { path: `/workspaces/${userId}/projects/${projectId}/settings`, signedIn: true, ready: "main" },
  { path: "/account", signedIn: true, ready: "main" },
  { path: "/help", signedIn: true, ready: "main" }
] as const;

async function overflowOf(page: Page): Promise<{ readonly overflow: number; readonly widest: string }> {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    let widest = "";
    let widestRight = width;
    for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
      const right = element.getBoundingClientRect().right;
      if (right > widestRight + 0.5) {
        widestRight = right;
        widest = `${element.tagName.toLowerCase()}.${[...element.classList].slice(0, 4).join(".")} (${Math.round(right)}px)`;
      }
    }
    return { overflow: document.documentElement.scrollWidth - width, widest };
  });
}

async function checkDevice(browser: Browser, device: BrowserContextOptions, label: string): Promise<string[]> {
  const failures: string[] = [];
  for (const entry of PAGES) {
    const context = await browser.newContext(device);
    if (entry.signedIn) {
      await context.addCookies([
        { name: "nuriteo_dev_session", value: "user", url: web.origin },
        { name: "nuriteo_dev_csrf", value: csrf, url: web.origin }
      ]);
    }
    const page = await context.newPage();
    try {
      await page.goto(`${web.origin}${entry.path}`, { waitUntil: "networkidle" });
      await page.locator(entry.ready).first().waitFor();
      const { overflow, widest } = await overflowOf(page);
      if (overflow > 0) failures.push(`${label} ${entry.path}: scrolls sideways by ${overflow}px; widest ${widest}`);
      const directory = process.env.NURITEO_SCREENSHOT_DIR;
      if (directory !== undefined) {
        fs.mkdirSync(directory, { recursive: true });
        await page.screenshot({
          fullPage: true,
          path: path.join(directory, `${label}-${entry.path}`.replaceAll(/[^a-z0-9]+/giu, "-") + ".png")
        });
      }
    } finally {
      await context.close();
    }
  }
  return failures;
}

try {
  const chrome = await chromium.launch({ headless: true });
  const safari = await webkit.launch({ headless: true });
  try {
    const failures = [
      ...(await checkDevice(chrome, devices["Pixel 7"]!, "Chromium Pixel 7")),
      ...(await checkDevice(
        chrome,
        { ...devices["Pixel 7"]!, viewport: { height: 667, width: 375 }, screen: { height: 667, width: 375 } },
        "Chromium 375px"
      )),
      ...(await checkDevice(safari, devices["iPhone 15"]!, "WebKit iPhone 15"))
    ];
    assert.deepEqual(failures, [], failures.join("\n"));
    if (unknownRequests.size > 0) console.log(`stub Core answered 404 to: ${[...unknownRequests].sort().join(", ")}`);
    console.log("mobile pages browser: ok");
  } finally {
    await chrome.close();
    await safari.close();
  }
} finally {
  await stopChild(web.child);
  core.close();
}

function json(response: http.ServerResponse, value: unknown, status = 200) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(value));
}
function problem(response: http.ServerResponse, status: number, code: string) {
  response.statusCode = status;
  response.setHeader("content-type", "application/problem+json");
  response.end(
    JSON.stringify({
      type: "about:blank",
      title: "Rejected",
      status,
      detail: "The request could not be completed.",
      instance: "/api/v1",
      code,
      request_id: "mobile-pages-request",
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
async function startWeb(port: number) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const webPort = await reservePort();
    const origin = `http://127.0.0.1:${webPort}`;
    const child = spawn(process.execPath, [serverEntry], {
      cwd: standaloneWeb,
      env: {
        ...process.env,
        HOSTNAME: "127.0.0.1",
        NURITEO_INTERNAL_API_URL: `http://127.0.0.1:${port}`,
        PORT: String(webPort)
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
function findStandaloneWeb(directory: string): string | undefined {
  if (!fs.existsSync(directory)) return undefined;
  if (directory.endsWith(`${path.sep}apps${path.sep}web`) && fs.existsSync(path.join(directory, "server.js")))
    return directory;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "node_modules") continue;
    const found = findStandaloneWeb(path.join(directory, entry.name));
    if (found !== undefined) return found;
  }
  return undefined;
}
