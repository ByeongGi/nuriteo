import assert from "node:assert/strict";

import { POST as duplicateProject } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/duplicates/route.ts";
import { GET as projectOrigin } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/origin/route.ts";
import {
  GET as listShareLinks,
  POST as createShareLink
} from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/share-links/route.ts";
import { DELETE as revokeShareLink } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/share-links/[linkId]/route.ts";
import { GET as sharedProject } from "../../src/app/api/v1/project-share-links/[token]/route.ts";
import { GET as sharedContent } from "../../src/app/api/v1/project-share-links/[token]/content/route.ts";
import { POST as duplicateShared } from "../../src/app/api/v1/project-share-links/[token]/duplicates/route.ts";

const ORIGIN = "https://nuriteo.example.test";
const OWNER_ID = "0199ee6c-c777-7000-8000-00000000f001";
const PROJECT_ID = "0199ee6c-c777-7000-8000-00000000f002";
const COPY_ID = "0199ee6c-c777-7000-8000-00000000f003";
const LINK_ID = "0199ee6c-c777-7000-8000-00000000f004";
const TOKEN = `nrt_share_${"B".repeat(43)}`;
const CSRF = `nrt_csrf_${"f".repeat(43)}`;
const IDEMPOTENCY_KEY = "project-duplicate-contract-0001";
const COOKIE = "nuriteo_dev_session=browser-session; nuriteo_dev_csrf=browser-csrf";
const PROJECT = `/api/v1/workspaces/users/${OWNER_ID}/projects/${PROJECT_ID}`;
const COPY_LOCATION = `/api/v1/workspaces/users/${OWNER_ID}/projects/${COPY_ID}`;
const projectParams = { params: Promise.resolve({ ownerType: "users", ownerId: OWNER_ID, projectId: PROJECT_ID }) };
const tokenParams = { params: Promise.resolve({ token: TOKEN }) };
const previousApiUrl = process.env.NURITEO_INTERNAL_API_URL;
const previousFetch = globalThis.fetch;

try {
  process.env.NURITEO_INTERNAL_API_URL = "http://core-api:8080";
  await duplicatesForwardBrowserProofsAndOnlyProjectLocations();
  await shareLinkManagementStaysOnTheProjectBoundary();
  await sharedProjectForwardsTheSessionCookie();
  await sharedContentIsBoundedAndCookieScoped();
  await malformedTokensNeverReachCore();
} finally {
  globalThis.fetch = previousFetch;
  if (previousApiUrl === undefined) delete process.env.NURITEO_INTERNAL_API_URL;
  else process.env.NURITEO_INTERNAL_API_URL = previousApiUrl;
}

async function duplicatesForwardBrowserProofsAndOnlyProjectLocations(): Promise<void> {
  const calls: Array<{ url: string; headers: Headers }> = [];
  let location = COPY_LOCATION;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return Response.json({}, { status: 201, headers: { location } });
  };
  const direct = await duplicateProject(mutation(`${PROJECT}/duplicates`), projectParams);
  assert.equal(direct.status, 201);
  assert.equal(direct.headers.get("location"), COPY_LOCATION);
  const viaLink = await duplicateShared(mutation(`/api/v1/project-share-links/${TOKEN}/duplicates`), tokenParams);
  assert.equal(viaLink.status, 201);
  assert.deepEqual(
    calls.map(({ url }) => url),
    [`http://core-api:8080${PROJECT}/duplicates`, `http://core-api:8080/api/v1/project-share-links/${TOKEN}/duplicates`]
  );
  for (const { headers } of calls) {
    assert.equal(headers.get("x-csrf-token"), CSRF);
    assert.equal(headers.get("idempotency-key"), IDEMPOTENCY_KEY);
    assert.equal(headers.get("cookie"), COOKIE);
  }
  location = "https://attacker.example.test/";
  const unsafe = await duplicateProject(mutation(`${PROJECT}/duplicates`), projectParams);
  assert.equal(unsafe.headers.get("location"), null);

  let fetched = false;
  globalThis.fetch = async () => {
    fetched = true;
    return Response.json({});
  };
  const withoutKey = mutation(`${PROJECT}/duplicates`);
  withoutKey.headers.delete("idempotency-key");
  assert.equal((await duplicateProject(withoutKey, projectParams)).status, 428);
  assert.equal(fetched, false);
}

async function shareLinkManagementStaysOnTheProjectBoundary(): Promise<void> {
  const calls: Array<{ method: string; url: string }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ method: init?.method ?? "GET", url: String(input) });
    return init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ items: [] });
  };
  await listShareLinks(get(`${PROJECT}/share-links`), projectParams);
  await createShareLink(mutation(`${PROJECT}/share-links`, { scope: "anyone", expiresAt: null }), projectParams);
  const revoked = await revokeShareLink(mutation(`${PROJECT}/share-links/${LINK_ID}`, undefined, "DELETE"), {
    params: Promise.resolve({ ownerType: "users", ownerId: OWNER_ID, projectId: PROJECT_ID, linkId: LINK_ID })
  });
  await projectOrigin(get(`${PROJECT}/origin`), projectParams);
  assert.equal(revoked.status, 204);
  assert.deepEqual(calls, [
    { method: "GET", url: `http://core-api:8080${PROJECT}/share-links` },
    { method: "POST", url: `http://core-api:8080${PROJECT}/share-links` },
    { method: "DELETE", url: `http://core-api:8080${PROJECT}/share-links/${LINK_ID}` },
    { method: "GET", url: `http://core-api:8080${PROJECT}/origin` }
  ]);
  const badLink = await revokeShareLink(mutation(`${PROJECT}/share-links/x`, undefined, "DELETE"), {
    params: Promise.resolve({ ownerType: "users", ownerId: OWNER_ID, projectId: PROJECT_ID, linkId: "x" })
  });
  assert.equal(badLink.status, 400);
}

async function sharedProjectForwardsTheSessionCookie(): Promise<void> {
  let headers = new Headers();
  globalThis.fetch = async (_input, init) => {
    headers = new Headers(init?.headers);
    return Response.json({ code: "AUTHENTICATION_REQUIRED" }, { status: 401 });
  };
  const response = await sharedProject(get(`/api/v1/project-share-links/${TOKEN}`), tokenParams);
  assert.equal(response.status, 401);
  assert.equal(headers.get("cookie"), COOKIE);
  assert.equal(headers.has("authorization"), false);
}

async function sharedContentIsBoundedAndCookieScoped(): Promise<void> {
  let headers = new Headers();
  let etag = `"shared-content-v4-${"C".repeat(43)}"`;
  globalThis.fetch = async (_input, init) => {
    headers = new Headers(init?.headers);
    return new Response(new Uint8Array([7, 8]), {
      headers: {
        "content-length": "2",
        "content-type": "application/vnd.nuriteo.published-project-bundle",
        "cross-origin-resource-policy": "same-origin",
        etag,
        "set-cookie": "must-not-cross=1",
        "x-content-type-options": "nosniff"
      }
    });
  };
  const response = await sharedContent(get(`/api/v1/project-share-links/${TOKEN}/content`), tokenParams);
  assert.equal(response.status, 200);
  assert.equal(headers.get("cookie"), COOKIE);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [7, 8]);

  etag = `"published-content-v4-${"C".repeat(43)}"`;
  assert.equal((await sharedContent(get(`/api/v1/project-share-links/${TOKEN}/content`), tokenParams)).status, 502);

  globalThis.fetch = async () => Response.json({}, { status: 404 });
  assert.equal((await sharedContent(get(`/api/v1/project-share-links/${TOKEN}/content`), tokenParams)).status, 404);
}

async function malformedTokensNeverReachCore(): Promise<void> {
  let fetched = false;
  globalThis.fetch = async () => {
    fetched = true;
    return Response.json({});
  };
  const bad = { params: Promise.resolve({ token: "nrt_share_../../admin" }) };
  assert.equal((await sharedProject(get("/api/v1/project-share-links/x"), bad)).status, 400);
  assert.equal((await sharedContent(get("/api/v1/project-share-links/x/content"), bad)).status, 400);
  assert.equal((await duplicateShared(mutation("/api/v1/project-share-links/x/duplicates"), bad)).status, 400);
  assert.equal(fetched, false);
}

function get(path: string): Request {
  return new Request(`${ORIGIN}${path}`, {
    headers: { authorization: "Bearer private", cookie: COOKIE, host: "nuriteo.example.test" }
  });
}

function mutation(
  path: string,
  body: unknown = {
    destinationOwner: { ownerType: "user", ownerId: OWNER_ID },
    slug: "copy",
    name: "Copy"
  },
  method = "POST"
): Request {
  const headers = new Headers({
    cookie: COOKIE,
    host: "nuriteo.example.test",
    "idempotency-key": IDEMPOTENCY_KEY,
    origin: ORIGIN,
    "x-csrf-token": CSRF
  });
  if (body !== undefined) headers.set("content-type", "application/json");
  return new Request(`${ORIGIN}${path}`, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers,
    method
  });
}
