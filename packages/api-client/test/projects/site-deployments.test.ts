import assert from "node:assert/strict";

import {
  ApiConfigurationError,
  ApiInvalidResponseError,
  connectDeployCredential,
  createApiClient,
  createSiteDeployment,
  deleteSiteDeployment,
  finalizeSiteDeployment,
  getProjectSite,
  isDeploymentFilePath,
  listDeployCredentials,
  listSiteDeployments,
  promoteSiteDeployment,
  siteDeploymentFilePath,
  updateProjectSite
} from "../../src/index.ts";
import type { ProjectOwner } from "../../src/index.ts";

const USER_ID = "018f22c4-3cb2-7cc8-98d8-b4f7f753f7bb";
const PROJECT_ID = "018f22c4-3cb8-7f31-b579-f044c9502bb7";
const DEPLOYMENT_ID = "0199ee6c-c777-7000-8000-000000090003";
const SHA = "a".repeat(64);
const CSRF = "nrt_csrf_site-deployments-client";
const OWNER: ProjectOwner = { ownerType: "user", ownerId: USER_ID };
const BASE = `/api/v1/workspaces/users/${USER_ID}/projects/${PROJECT_ID}`;

await siteContract();
await deploymentFlowContract();
await credentialContract();
await rejectsInvalidResponses();
await invalidRequestsFailBeforeFetch();

async function siteContract(): Promise<void> {
  const calls: Array<{ url: string; method: string | undefined; body: unknown; csrf: string | null }> = [];
  const client = recording(calls, [json(site()), json(site({ spaFallback: true, outputDirectory: "build" }))]);
  const read = await getProjectSite(client, { owner: OWNER, projectId: PROJECT_ID });
  assert.equal(read.data.url, "https://demo-abcdefgh.sites.example.net");
  assert.equal(read.data.limits.maxFiles, 2000);
  const updated = await updateProjectSite(
    client,
    {
      owner: OWNER,
      projectId: PROJECT_ID,
      outputDirectory: "build",
      buildCommand: "  npm run build  ",
      spaFallback: true
    },
    { csrfToken: CSRF }
  );
  assert.equal(updated.data.spaFallback, true);
  assert.deepEqual(
    calls.map((call) => [call.method ?? "GET", call.url]),
    [
      ["GET", `${BASE}/site`],
      ["PUT", `${BASE}/site`]
    ]
  );
  assert.deepEqual(calls[1]!.body, { outputDirectory: "build", buildCommand: "npm run build", spaFallback: true });
  assert.equal(calls[1]!.csrf, CSRF);
}

async function deploymentFlowContract(): Promise<void> {
  const calls: Array<{ url: string; method: string | undefined; body: unknown; csrf: string | null }> = [];
  const client = recording(calls, [
    json({ deployment: deployment({ state: "uploading", isCurrent: false, readyAt: null }), uploadSha256: [SHA] }, 201),
    json(deployment()),
    json(deployment()),
    json({ items: [deployment(), deployment({ id: "0199ee6c-c777-7000-8000-000000090004", isCurrent: false })] }),
    new Response(null, { status: 204 })
  ]);
  const created = await createSiteDeployment(
    client,
    {
      owner: OWNER,
      projectId: PROJECT_ID,
      target: "nuriteo",
      spaFallback: false,
      files: [{ path: "index.html", size: 12, sha256: SHA }]
    },
    { csrfToken: CSRF }
  );
  assert.deepEqual(created.data.uploadSha256, [SHA]);
  assert.equal(
    siteDeploymentFilePath({ owner: OWNER, projectId: PROJECT_ID, deploymentId: DEPLOYMENT_ID, sha256: SHA }),
    `/workspaces/users/${USER_ID}/projects/${PROJECT_ID}/deployments/${DEPLOYMENT_ID}/files/${SHA}`
  );
  const input = { owner: OWNER, projectId: PROJECT_ID, deploymentId: DEPLOYMENT_ID };
  const ready = await finalizeSiteDeployment(client, { ...input, promote: true }, { csrfToken: CSRF });
  assert.equal(ready.data.state, "ready");
  await promoteSiteDeployment(client, input, { csrfToken: CSRF });
  const list = await listSiteDeployments(client, { owner: OWNER, projectId: PROJECT_ID });
  assert.equal(list.data.items.length, 2);
  await deleteSiteDeployment(client, input, { csrfToken: CSRF });
  assert.deepEqual(
    calls.map((call) => [call.method ?? "GET", call.url.replace(BASE, "")]),
    [
      ["POST", "/deployments"],
      ["POST", `/deployments/${DEPLOYMENT_ID}/finalize`],
      ["POST", `/deployments/${DEPLOYMENT_ID}/promote`],
      ["GET", "/deployments"],
      ["DELETE", `/deployments/${DEPLOYMENT_ID}`]
    ]
  );
  assert.deepEqual(calls[0]!.body, {
    target: "nuriteo",
    spaFallback: false,
    files: [{ path: "index.html", size: 12, sha256: SHA }]
  });
  assert.deepEqual(calls[1]!.body, { promote: true });
  assert.ok(
    calls.filter((call) => call.method !== undefined && call.method !== "GET").every((call) => call.csrf === CSRF)
  );
}

async function credentialContract(): Promise<void> {
  const calls: Array<{ url: string; method: string | undefined; body: unknown; csrf: string | null }> = [];
  const credential = {
    provider: "netlify",
    accountName: "Demo",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z"
  };
  const client = recording(calls, [json(credential), json({ items: [credential] })]);
  const connected = await connectDeployCredential(
    client,
    { provider: "netlify", token: " tok_123 " },
    { csrfToken: CSRF }
  );
  assert.equal(connected.data.accountName, "Demo");
  assert.deepEqual(calls[0]!.body, { token: "tok_123" });
  assert.equal(calls[0]!.url, "/api/v1/me/deploy-credentials/netlify");
  const listed = await listDeployCredentials(client);
  assert.equal(listed.data.items[0]!.provider, "netlify");
  // The token never appears in a response the client accepts.
  await assert.rejects(
    connectDeployCredential(
      single({ ...credential, token: "tok_123" }),
      { provider: "netlify", token: "tok_123" },
      { csrfToken: CSRF }
    ),
    ApiInvalidResponseError
  );
}

async function rejectsInvalidResponses(): Promise<void> {
  const input = { owner: OWNER, projectId: PROJECT_ID };
  await assert.rejects(getProjectSite(single(site({ url: "javascript:alert(1)" })), input), ApiInvalidResponseError);
  await assert.rejects(getProjectSite(single(site({ hostingAvailable: false })), input), ApiInvalidResponseError);
  await assert.rejects(
    listSiteDeployments(single({ items: [deployment({ state: "failed", isCurrent: true })] }), input),
    ApiInvalidResponseError
  );
  await assert.rejects(
    listSiteDeployments(single({ items: [deployment(), deployment()] }), input),
    ApiInvalidResponseError
  );
  await assert.rejects(
    createSiteDeployment(
      single({ deployment: deployment({ state: "uploading", isCurrent: false }), uploadSha256: ["b".repeat(64)] }, 201),
      { ...input, target: "nuriteo", spaFallback: false, files: [{ path: "index.html", size: 1, sha256: SHA }] },
      { csrfToken: CSRF }
    ),
    ApiInvalidResponseError
  );
}

async function invalidRequestsFailBeforeFetch(): Promise<void> {
  const client = createApiClient({
    fetch: async () => {
      throw new Error("must not fetch");
    }
  });
  const input = { owner: OWNER, projectId: PROJECT_ID };
  for (const path of ["../x", "/abs", "a//b", "a/./b", "a?b", "a#b", "a%2f", "a\\b", ""]) {
    assert.equal(isDeploymentFilePath(path), false, path);
  }
  assert.equal(isDeploymentFilePath("assets/app.js"), true);
  await assert.rejects(
    createSiteDeployment(client, { ...input, target: "nuriteo", spaFallback: false, files: [] }, { csrfToken: CSRF }),
    ApiConfigurationError
  );
  await assert.rejects(
    createSiteDeployment(
      client,
      {
        ...input,
        target: "nuriteo",
        spaFallback: false,
        files: [
          { path: "a.txt", size: 1, sha256: SHA },
          { path: "a.txt", size: 1, sha256: SHA }
        ]
      },
      { csrfToken: CSRF }
    ),
    ApiConfigurationError
  );
  await assert.rejects(
    createSiteDeployment(
      client,
      { ...input, target: "ftp" as "nuriteo", spaFallback: false, files: [{ path: "a", size: 1, sha256: SHA }] },
      { csrfToken: CSRF }
    ),
    ApiConfigurationError
  );
  await assert.rejects(
    updateProjectSite(
      client,
      { ...input, outputDirectory: "../out", buildCommand: null, spaFallback: false },
      { csrfToken: CSRF }
    ),
    ApiConfigurationError
  );
  await assert.rejects(
    connectDeployCredential(client, { provider: "netlify", token: "has space" }, { csrfToken: CSRF }),
    ApiConfigurationError
  );
  assert.throws(
    () => siteDeploymentFilePath({ ...input, deploymentId: DEPLOYMENT_ID, sha256: "A".repeat(64) }),
    ApiConfigurationError
  );
}

function site(overrides: Record<string, unknown> = {}) {
  return {
    hostingAvailable: true,
    url: "https://demo-abcdefgh.sites.example.net",
    outputDirectory: "dist",
    buildCommand: null,
    spaFallback: false,
    currentDeploymentId: null,
    limits: { maxFiles: 2000, maxFileBytes: 10485760, maxTotalBytes: 104857600, maxDeployments: 30 },
    ...overrides
  };
}

function deployment(overrides: Record<string, unknown> = {}) {
  return {
    id: DEPLOYMENT_ID,
    target: "nuriteo",
    state: "ready",
    spaFallback: false,
    fileCount: 1,
    totalBytes: 12,
    createdAt: "2026-12-01T00:00:00Z",
    readyAt: "2026-12-01T00:00:01Z",
    createdByDisplayName: "Demo",
    url: "https://abcdefghijklmnopqrst.sites.example.net",
    isCurrent: true,
    failureCode: null,
    ...overrides
  };
}

function recording(
  calls: Array<{ url: string; method: string | undefined; body: unknown; csrf: string | null }>,
  queue: Response[]
) {
  return createApiClient({
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method === "GET" ? undefined : init?.method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        csrf: new Headers(init?.headers).get("x-csrf-token")
      });
      return queue.shift()!;
    }
  });
}

function single(payload: unknown, status = 200) {
  return createApiClient({ fetch: async () => json(payload, status) });
}

function json(payload: unknown, status = 200): Response {
  return Response.json(payload, { status });
}
