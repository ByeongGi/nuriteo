import assert from "node:assert/strict";

import { createApiClient } from "@nuriteo/api-client";

import { forwardDeploymentFile, forwardDeployCredential } from "../../src/lib/api/deploy-bff.ts";
import { siteLabelForHost, siteResponse, sitesHostFromEnvironment } from "../../src/lib/sites/site-host.ts";
import {
  checkDeployableFiles,
  deploySite,
  detectOutputDirectory,
  filesUnder
} from "../../src/projects/studio/_utils/site-deploy.ts";
import { readKernelOutput, runKernelBuild } from "../../src/projects/studio/_utils/site-deploy-sources.ts";
import type { DeployTerminal, DeployWorkbench } from "../../src/projects/studio/_utils/site-deploy-sources.ts";

const ORIGIN = "https://nuriteo.example.test";
const CSRF = `nrt_csrf_${"a".repeat(43)}`;
const USER_ID = "018f22c4-3cb2-7cc8-98d8-b4f7f753f7bb";
const PROJECT_ID = "018f22c4-3cb8-7f31-b579-f044c9502bb7";
const DEPLOYMENT_ID = "0199ee6c-c777-7000-8000-000000090003";
const SHA = "b".repeat(64);
const LIMITS = { maxFiles: 10, maxFileBytes: 100, maxTotalBytes: 150, maxDeployments: 30 };
const originalUrl = process.env.NURITEO_INTERNAL_API_URL;
const encoder = new TextEncoder();

try {
  process.env.NURITEO_INTERNAL_API_URL = "http://core.internal:8080";
  sitesHostParsing();
  await siteProxyIsolatesAndForwards();
  await deploymentFileRelay();
  await credentialRoutesRejectUnknownProviders();
  outputSelection();
  await deployUploadsOnlyMissingAndWaitsForPublish();
  await kernelBuildAndOutput();
} finally {
  if (originalUrl === undefined) delete process.env.NURITEO_INTERNAL_API_URL;
  else process.env.NURITEO_INTERNAL_API_URL = originalUrl;
}

function sitesHostParsing(): void {
  assert.deepEqual(sitesHostFromEnvironment("https://sites.example.net/"), { host: "sites.example.net" });
  assert.deepEqual(sitesHostFromEnvironment("http://sites.localhost:3100"), { host: "sites.localhost" });
  for (const value of [
    undefined,
    "",
    "http://sites.example.net",
    "https://sites.example.net/path",
    "https://10.0.0.1",
    "https://user@sites.example.net"
  ]) {
    assert.equal(sitesHostFromEnvironment(value), null, String(value));
  }
  const sites = { host: "sites.example.net" };
  assert.equal(siteLabelForHost("demo-abcdefgh.sites.example.net", sites), "demo-abcdefgh");
  assert.equal(siteLabelForHost("abcdefghijklmnopqrst.sites.example.net", sites), "abcdefghijklmnopqrst");
  assert.equal(siteLabelForHost("sites.example.net", sites), null);
  assert.equal(siteLabelForHost("a.b.sites.example.net", sites), null);
  assert.equal(siteLabelForHost("UPPER.sites.example.net", sites), null);
  assert.equal(siteLabelForHost("nuriteo.example.test", sites), undefined);
}

async function siteProxyIsolatesAndForwards(): Promise<void> {
  let upstreamUrl = "";
  let upstreamHeaders = new Headers();
  const fetchStub: typeof fetch = async (input, init) => {
    upstreamUrl = String(input);
    upstreamHeaders = new Headers(init?.headers);
    return new Response("<h1>hi</h1>", {
      headers: {
        "cache-control": "public, max-age=0, must-revalidate",
        "content-type": "text/html; charset=utf-8",
        etag: '"abc"',
        "set-cookie": "steal=1",
        "x-internal": "secret"
      }
    });
  };
  const request = new Request("https://demo-abcdefgh.sites.example.net/docs/a%20b.html", {
    headers: { cookie: "__Host-nuriteo_session=secret", "if-none-match": '"abc"' }
  });
  const response = await siteResponse(request, "demo-abcdefgh", fetchStub);
  assert.equal(upstreamUrl, "http://core.internal:8080/api/v1/site-files/demo-abcdefgh?path=%2Fdocs%2Fa%2520b.html");
  assert.equal(upstreamHeaders.get("cookie"), null);
  assert.equal(upstreamHeaders.get("if-none-match"), '"abc"');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(response.headers.get("content-security-policy"), "frame-ancestors 'self'");
  assert.equal(response.headers.get("etag"), '"abc"');
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-internal"), null);
  assert.equal(await response.text(), "<h1>hi</h1>");

  const post = await siteResponse(
    new Request("https://demo-abcdefgh.sites.example.net/", { method: "POST" }),
    "demo-abcdefgh",
    fetchStub
  );
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("x-content-type-options"), "nosniff");
  const failing = await siteResponse(
    new Request("https://demo-abcdefgh.sites.example.net/"),
    "demo-abcdefgh",
    async () => new Response("boom", { status: 500 })
  );
  assert.equal(failing.status, 502);
  const head = await siteResponse(
    new Request("https://demo-abcdefgh.sites.example.net/", { method: "HEAD" }),
    "demo-abcdefgh",
    fetchStub
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
}

async function deploymentFileRelay(): Promise<void> {
  const params = {
    ownerType: "users",
    ownerId: USER_ID,
    projectId: PROJECT_ID,
    deploymentId: DEPLOYMENT_ID,
    sha256: SHA
  };
  const path = `/api/v1/workspaces/users/${USER_ID}/projects/${PROJECT_ID}/deployments/${DEPLOYMENT_ID}/files/${SHA}`;
  let upstream: { url: string; headers: Headers; body: Uint8Array } | undefined;
  const fetchStub: typeof fetch = async (input, init) => {
    upstream = { url: String(input), headers: new Headers(init?.headers), body: init?.body as Uint8Array };
    return new Response(null, { status: 204 });
  };
  const ok = await forwardDeploymentFile(fileRequest(path, {}), params, fetchStub);
  assert.equal(ok.status, 204);
  assert.equal(upstream?.url, `http://core.internal:8080${path}`);
  assert.equal(upstream?.headers.get("x-csrf-token"), CSRF);
  assert.equal(upstream?.headers.get("content-type"), "application/octet-stream");
  assert.deepEqual([...upstream!.body], [1, 2, 3]);

  upstream = undefined;
  assert.equal(
    (await forwardDeploymentFile(fileRequest(path, { origin: "https://evil.example" }), params, fetchStub)).status,
    403
  );
  assert.equal(
    (await forwardDeploymentFile(fileRequest(path, { "x-csrf-token": "nope" }), params, fetchStub)).status,
    403
  );
  assert.equal(
    (await forwardDeploymentFile(fileRequest(path, { "content-type": "text/html" }), params, fetchStub)).status,
    415
  );
  assert.equal(
    (await forwardDeploymentFile(fileRequest(path, { "content-length": String(11 * 1024 * 1024) }), params, fetchStub))
      .status,
    413
  );
  assert.equal(
    (await forwardDeploymentFile(fileRequest(path, {}), { ...params, sha256: "../x" }, fetchStub)).status,
    400
  );
  assert.equal(upstream, undefined);

  const rejected = await forwardDeploymentFile(fileRequest(path, {}), params, async () =>
    Response.json({ status: 422 }, { status: 422, headers: { "content-type": "application/problem+json" } })
  );
  assert.equal(rejected.status, 422);
}

async function credentialRoutesRejectUnknownProviders(): Promise<void> {
  const response = await forwardDeployCredential(
    new Request(`${ORIGIN}/api/v1/me/deploy-credentials/github`, {
      method: "PUT",
      headers: { host: "nuriteo.example.test", origin: ORIGIN, "x-csrf-token": CSRF }
    }),
    "github",
    "PUT"
  );
  assert.equal(response.status, 400);
}

function outputSelection(): void {
  assert.equal(detectOutputDirectory(["src", "build", "dist"]), "dist");
  assert.equal(detectOutputDirectory(["src", "out"]), "out");
  assert.equal(detectOutputDirectory(["src"]), undefined);
  const files = [
    { path: "dist/index.html", bytes: encoder.encode("<html>") },
    { path: "dist/assets/app.js", bytes: encoder.encode("x") },
    { path: "distant/other.txt", bytes: encoder.encode("y") },
    { path: "src/main.ts", bytes: encoder.encode("z") }
  ];
  assert.deepEqual(
    filesUnder("dist", files).map((file) => file.path),
    ["index.html", "assets/app.js"]
  );
  assert.equal(checkDeployableFiles(filesUnder("dist", files), LIMITS), undefined);
  assert.match(checkDeployableFiles([], LIMITS) ?? "", /배포할 파일이 없습니다/u);
  assert.match(checkDeployableFiles([{ path: "app.js", bytes: encoder.encode("x") }], LIMITS) ?? "", /index\.html/u);
  assert.match(checkDeployableFiles([{ path: "index.html", bytes: new Uint8Array(101) }], LIMITS) ?? "", /보다 커서/u);
  assert.match(
    checkDeployableFiles(
      [
        { path: "index.html", bytes: new Uint8Array(90) },
        { path: "b.html", bytes: new Uint8Array(90) }
      ],
      LIMITS
    ) ?? "",
    /한도/u
  );
  assert.match(
    checkDeployableFiles(
      [
        { path: "index.html", bytes: new Uint8Array(1) },
        { path: "a?b", bytes: new Uint8Array(1) }
      ],
      LIMITS
    ) ?? "",
    /파일 이름/u
  );
}

async function deployUploadsOnlyMissingAndWaitsForPublish(): Promise<void> {
  const index = encoder.encode("<html>");
  const indexSha = await sha256(index);
  const calls: string[] = [];
  const responses = [
    Response.json(
      { deployment: deployment({ state: "uploading", readyAt: null, target: "netlify" }), uploadSha256: [indexSha] },
      { status: 201 }
    ),
    Response.json(deployment({ state: "publishing", readyAt: null, target: "netlify" })),
    Response.json({ items: [deployment({ state: "publishing", readyAt: null, target: "netlify" })] }),
    Response.json({ items: [deployment({ state: "ready", target: "netlify", url: "https://demo.netlify.app" })] })
  ];
  const client = createApiClient({
    fetch: async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return responses.shift()!;
    }
  });
  const uploads: string[] = [];
  const phases: string[] = [];
  const result = await deploySite({
    client,
    csrfToken: CSRF,
    project: { owner: { ownerType: "user", ownerId: USER_ID }, projectId: PROJECT_ID },
    target: "netlify",
    spaFallback: true,
    promote: true,
    files: [
      { path: "index.html", bytes: index },
      { path: "copy.html", bytes: index }
    ],
    fetch: async (input, init) => {
      uploads.push(`${init?.method} ${String(input)} ${new Headers(init?.headers).get("x-csrf-token")}`);
      return new Response(null, { status: 204 });
    },
    onProgress: (progress) => phases.push(progress.phase),
    sleep: async () => undefined
  });
  assert.equal(result.state, "ready");
  assert.equal(result.url, "https://demo.netlify.app");
  assert.deepEqual(uploads, [
    `PUT /api/v1/workspaces/users/${USER_ID}/projects/${PROJECT_ID}/deployments/${DEPLOYMENT_ID}/files/${indexSha} ${CSRF}`
  ]);
  assert.equal(calls.length, 4);
  assert.deepEqual([...new Set(phases)], ["hashing", "uploading", "finalizing", "publishing"]);
}

async function kernelBuildAndOutput(): Promise<void> {
  const inputs: string[] = [];
  const files = new Map([
    ["/workspace/dist/index.html", encoder.encode("<html>")],
    ["/workspace/dist/a/b.js", encoder.encode("b")]
  ]);
  let exit!: (status: { kind: string; code?: number }) => void;
  const terminal: DeployTerminal = {
    exited: new Promise((resolve) => {
      exit = resolve;
    }),
    onOutput: (listener) => {
      queueMicrotask(() => listener(encoder.encode("vite build\n")));
      return () => undefined;
    },
    input: (data) => {
      inputs.push(data);
      queueMicrotask(() => exit({ kind: "exited", code: 0 }));
    },
    close: async () => undefined
  };
  const workbench: DeployWorkbench = {
    openTerminal: async (options) => {
      assert.equal(options.cwd, "/workspace");
      return terminal;
    },
    listTree: async (root) => {
      assert.equal(root, "/workspace/dist");
      return [
        { path: "a", kind: "directory" },
        { path: "a/b.js", kind: "file" },
        { path: "index.html", kind: "file" }
      ];
    },
    readFile: async (path) => files.get(path) ?? null
  };
  const logs: string[] = [];
  const build = await runKernelBuild(workbench, "npm run build", [], (log) => logs.push(log));
  assert.equal(build.ok, true);
  assert.deepEqual(inputs, ["npm run build; exit $?\n"]);
  const output = await readKernelOutput(workbench, "dist");
  assert.deepEqual(
    output.map((file) => file.path),
    ["a/b.js", "index.html"]
  );
}

function fileRequest(path: string, overrides: Record<string, string>): Request {
  const headers = new Headers({
    "content-type": "application/octet-stream",
    host: "nuriteo.example.test",
    origin: ORIGIN,
    "x-csrf-token": CSRF,
    "x-forwarded-proto": "https"
  });
  for (const [name, value] of Object.entries(overrides)) headers.set(name, value);
  return new Request(`${ORIGIN}${path}`, { method: "PUT", headers, body: new Uint8Array([1, 2, 3]) });
}

function deployment(overrides: Record<string, unknown>) {
  return {
    id: DEPLOYMENT_ID,
    target: "nuriteo",
    state: "ready",
    spaFallback: true,
    fileCount: 2,
    totalBytes: 12,
    createdAt: "2026-12-01T00:00:00Z",
    readyAt: "2026-12-01T00:00:01Z",
    createdByDisplayName: "Demo",
    url: null,
    isCurrent: false,
    failureCode: null,
    ...overrides
  };
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
