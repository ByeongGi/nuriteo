import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const applicationOrigin = "http://app.localhost:3042";
const token = `nrt_share_${"D".repeat(43)}`;
const sessionCookie = "nuriteo_dev_session=member-session";
const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-share-preview-binding-"));
const signingKeyFile = path.join(temporaryDirectory, "signing-key");
fs.writeFileSync(signingKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });

const originalEnvironment = {
  externalUrl: process.env.NURITEO_EXTERNAL_URL,
  internalApiUrl: process.env.NURITEO_INTERNAL_API_URL,
  previewBaseDomain: process.env.NURITEO_PREVIEW_BASE_DOMAIN,
  signingKeyFile: process.env.NURITEO_PREVIEW_SIGNING_KEY_FILE
};
const originalFetch = globalThis.fetch;

process.env.NURITEO_EXTERNAL_URL = applicationOrigin;
process.env.NURITEO_INTERNAL_API_URL = "http://core.internal";
process.env.NURITEO_PREVIEW_BASE_DOMAIN = "preview.localhost";
process.env.NURITEO_PREVIEW_SIGNING_KEY_FILE = signingKeyFile;

try {
  const { POST } = await import("../../src/app/api/runtime-preview/share-bindings/route.ts");
  const coreRequests: Headers[] = [];
  let linkStatus = 200;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    assert.equal(url.pathname, `/api/v1/project-share-links/${token}`);
    coreRequests.push(new Headers(init?.headers));
    return linkStatus === 200
      ? Response.json({
          name: "Shared",
          template: "vite-react",
          scope: "organization",
          expiresAt: null,
          version: 2,
          hasContent: true
        })
      : Response.json(
          { code: "NOT_FOUND", status: linkStatus },
          { status: linkStatus, headers: { "content-type": "application/problem+json" } }
        );
  };

  const response = await POST(bindingRequest());
  assert.equal(response.status, 201);
  const body = (await response.json()) as { runtimeId: string; ttlMs: number };
  assert.match(body.runtimeId, /^[a-z2-7]{45}$/u);
  // Core sees the session so organization-only links resolve, but never other credentials.
  assert.equal(coreRequests[0]?.get("cookie"), sessionCookie);
  assert.equal(coreRequests[0]?.get("authorization"), null);

  linkStatus = 404;
  assert.equal((await POST(bindingRequest())).status, 404);

  const before = coreRequests.length;
  assert.equal((await POST(bindingRequest({ token: "nrt_share_short", port: 4173 }))).status, 400);
  assert.equal((await POST(bindingRequest(undefined, "https://attacker.example"))).status, 403);
  assert.equal(coreRequests.length, before);

  linkStatus = 200;
  let limited = 0;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if ((await POST(bindingRequest())).status === 429) limited += 1;
  }
  assert.ok(limited > 0, "one link cannot mint unbounded preview bindings");
} finally {
  globalThis.fetch = originalFetch;
  restore("NURITEO_EXTERNAL_URL", originalEnvironment.externalUrl);
  restore("NURITEO_INTERNAL_API_URL", originalEnvironment.internalApiUrl);
  restore("NURITEO_PREVIEW_BASE_DOMAIN", originalEnvironment.previewBaseDomain);
  restore("NURITEO_PREVIEW_SIGNING_KEY_FILE", originalEnvironment.signingKeyFile);
  fs.rmSync(temporaryDirectory, { force: true, recursive: true });
}

function bindingRequest(input: unknown = { port: 4173, token }, origin = applicationOrigin): Request {
  return new Request(`${applicationOrigin}/api/runtime-preview/share-bindings`, {
    body: JSON.stringify(input),
    headers: {
      authorization: "Bearer must-not-forward",
      cookie: sessionCookie,
      "content-type": "application/json",
      origin
    },
    method: "POST"
  });
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
