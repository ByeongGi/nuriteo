import assert from "node:assert/strict";

import {
  ApiConfigurationError,
  ApiInvalidResponseError,
  createApiClient,
  createProjectShareLink,
  duplicateProject,
  duplicateSharedProject,
  getProjectOrigin,
  getSharedProject,
  isProjectShareToken,
  listProjectShareLinks,
  projectShareLinkContentPath,
  revokeProjectShareLink
} from "../../src/index.ts";
import type { ProjectOwner } from "../../src/index.ts";

const USER_ID = "018f22c4-3cb2-7cc8-98d8-b4f7f753f7bb";
const ORGANIZATION_ID = "0199ee6c-c777-7000-8000-000000090010";
const PROJECT_ID = "018f22c4-3cb8-7f31-b579-f044c9502bb7";
const COPY_ID = "0199ee6c-c777-7000-8000-000000090001";
const LINK_ID = "0199ee6c-c777-7000-8000-000000090002";
const TOKEN = `nrt_share_${"A".repeat(43)}`;
const PUBLIC_ID = "ExESEhISEhISEhISEhISEhISEhISEhISEhISEhISEgA";
const CSRF = "nrt_csrf_project-sharing-client";
const OWNER: ProjectOwner = { ownerType: "user", ownerId: USER_ID };
const ORGANIZATION: ProjectOwner = { ownerType: "organization", ownerId: ORGANIZATION_ID };

await duplicateContract();
await originContract();
await shareLinkManagementContract();
await sharedProjectContract();
await invalidRequestsFailBeforeFetch();

async function duplicateContract(): Promise<void> {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const location = `/api/v1/workspaces/users/${USER_ID}/projects/${COPY_ID}`;
  const queue = [json(duplicatePayload(false), 201, { location }), json(duplicatePayload(true), 200, { location })];
  const client = createApiClient({
    fetch: async (input, init) => {
      calls.push({ url: String(input), init });
      return queue.shift()!;
    }
  });
  const destination = {
    destinationOwner: OWNER,
    slug: "copy",
    name: "Copy",
    idempotencyKey: "duplicate-request-01"
  };
  const created = await duplicateProject(
    client,
    {
      owner: ORGANIZATION,
      projectId: PROJECT_ID,
      ...destination
    },
    { csrfToken: CSRF }
  );
  const shared = await duplicateSharedProject(
    client,
    { token: TOKEN, ...destination },
    {
      csrfToken: CSRF
    }
  );
  assert.equal(created.location, location);
  assert.equal(created.data.idempotentRetry, false);
  assert.equal(shared.data.idempotentRetry, true);
  assert.deepEqual(
    calls.map(({ url, init }) => ({
      url,
      body: JSON.parse(String(init?.body)),
      csrf: new Headers(init?.headers).get("x-csrf-token"),
      idempotency: new Headers(init?.headers).get("idempotency-key")
    })),
    [
      {
        url: `/api/v1/workspaces/organizations/${ORGANIZATION_ID}/projects/${PROJECT_ID}/duplicates`,
        body: { destinationOwner: OWNER, slug: "copy", name: "Copy" },
        csrf: CSRF,
        idempotency: "duplicate-request-01"
      },
      {
        url: `/api/v1/project-share-links/${TOKEN}/duplicates`,
        body: { destinationOwner: OWNER, slug: "copy", name: "Copy" },
        csrf: CSRF,
        idempotency: "duplicate-request-01"
      }
    ]
  );

  // A copy in a different workspace or with a wrong Location fails closed.
  await assert.rejects(
    () =>
      duplicateProject(
        single(
          { ...duplicatePayload(false), project: { ...duplicatePayload(false).project, ownerId: ORGANIZATION_ID } },
          201,
          { location }
        ),
        { owner: OWNER, projectId: PROJECT_ID, ...destination },
        { csrfToken: CSRF }
      ),
    ApiInvalidResponseError
  );
  await assert.rejects(
    () =>
      duplicateProject(
        single(duplicatePayload(false), 201, { location: "/elsewhere" }),
        { owner: OWNER, projectId: PROJECT_ID, ...destination },
        { csrfToken: CSRF }
      ),
    ApiInvalidResponseError
  );
}

async function originContract(): Promise<void> {
  const none = await getProjectOrigin(single({ origin: null }), {
    owner: OWNER,
    projectId: PROJECT_ID
  });
  assert.equal(none.data.origin, null);
  const project = await getProjectOrigin(
    single({
      origin: {
        kind: "project",
        duplicatedAt: "2026-12-01T00:00:00Z",
        sourceName: "Source",
        sourceProject: { id: PROJECT_ID, ownerType: "organization", ownerId: ORGANIZATION_ID },
        sourcePublicId: null,
        sourceVersionNumber: null
      }
    }),
    { owner: OWNER, projectId: COPY_ID }
  );
  assert.equal(project.data.origin?.sourceProject?.id, PROJECT_ID);
  const example = await getProjectOrigin(
    single({
      origin: {
        kind: "published-example",
        duplicatedAt: "2026-12-01T00:00:00Z",
        sourceName: null,
        sourceProject: null,
        sourcePublicId: PUBLIC_ID,
        sourceVersionNumber: 2
      }
    }),
    { owner: OWNER, projectId: COPY_ID }
  );
  assert.equal(example.data.origin?.sourcePublicId, PUBLIC_ID);
  await assert.rejects(
    () =>
      getProjectOrigin(
        single({
          origin: {
            kind: "published-example",
            duplicatedAt: "2026-12-01T00:00:00Z",
            sourceName: null,
            sourceProject: { id: PROJECT_ID, ownerType: "user", ownerId: USER_ID },
            sourcePublicId: PUBLIC_ID,
            sourceVersionNumber: 2
          }
        }),
        { owner: OWNER, projectId: COPY_ID }
      ),
    ApiInvalidResponseError
  );
}

async function shareLinkManagementContract(): Promise<void> {
  const calls: Array<{ method: string; url: string; body: unknown; csrf: string | null }> = [];
  const queue = [
    json({ items: [link("active"), { ...link("revoked"), revokedAt: "2026-12-02T00:00:00Z" }] }),
    json({ link: link("active"), token: TOKEN }, 201),
    new Response(null, { status: 204 })
  ];
  const client = createApiClient({
    fetch: async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        csrf: new Headers(init?.headers).get("x-csrf-token")
      });
      return queue.shift()!;
    }
  });
  const listed = await listProjectShareLinks(client, { owner: ORGANIZATION, projectId: PROJECT_ID });
  assert.equal(listed.data.items.length, 2);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+Z$/u, "Z");
  const created = await createProjectShareLink(
    client,
    {
      owner: ORGANIZATION,
      projectId: PROJECT_ID,
      scope: "organization",
      expiresAt
    },
    { csrfToken: CSRF }
  );
  assert.equal(created.data.token, TOKEN);
  await revokeProjectShareLink(
    client,
    {
      owner: ORGANIZATION,
      projectId: PROJECT_ID,
      linkId: LINK_ID
    },
    { csrfToken: CSRF }
  );
  const base = `/api/v1/workspaces/organizations/${ORGANIZATION_ID}/projects/${PROJECT_ID}/share-links`;
  assert.deepEqual(calls, [
    { method: "GET", url: base, body: undefined, csrf: null },
    { method: "POST", url: base, body: { scope: "organization", expiresAt }, csrf: CSRF },
    { method: "DELETE", url: `${base}/${LINK_ID}`, body: undefined, csrf: CSRF }
  ]);

  // Revoked links must carry their revocation time, and a token is never echoed back malformed.
  await assert.rejects(
    () => listProjectShareLinks(single({ items: [link("revoked")] }), { owner: OWNER, projectId: PROJECT_ID }),
    ApiInvalidResponseError
  );
  await assert.rejects(
    () =>
      createProjectShareLink(
        single({ link: link("active"), token: "short" }, 201),
        {
          owner: OWNER,
          projectId: PROJECT_ID,
          scope: "anyone",
          expiresAt: null
        },
        { csrfToken: CSRF }
      ),
    ApiInvalidResponseError
  );
  await assert.rejects(
    () =>
      listProjectShareLinks(single({ items: [{ ...link("active"), tokenDigest: "x" }] }), {
        owner: OWNER,
        projectId: PROJECT_ID
      }),
    ApiInvalidResponseError
  );
}

async function sharedProjectContract(): Promise<void> {
  const shared = await getSharedProject(
    single({
      name: "Shared",
      template: "vite-react",
      scope: "anyone",
      expiresAt: null,
      version: 3,
      hasContent: true
    }),
    { token: TOKEN }
  );
  assert.equal(shared.data.name, "Shared");
  assert.equal(projectShareLinkContentPath({ token: TOKEN }), `/project-share-links/${TOKEN}/content`);
  assert.equal(isProjectShareToken(TOKEN), true);
  assert.equal(isProjectShareToken(`${TOKEN}x`), false);
  await assert.rejects(
    () =>
      getSharedProject(
        single({
          name: "Shared",
          template: "vite-react",
          scope: "anyone",
          expiresAt: null,
          version: 3,
          hasContent: true,
          projectId: PROJECT_ID
        }),
        { token: TOKEN }
      ),
    ApiInvalidResponseError
  );
}

async function invalidRequestsFailBeforeFetch(): Promise<void> {
  let fetched = false;
  const client = createApiClient({
    fetch: async () => {
      fetched = true;
      return json({});
    }
  });
  await assert.rejects(() => getSharedProject(client, { token: "nrt_share_short" }), ApiConfigurationError);
  await assert.rejects(
    () =>
      createProjectShareLink(
        client,
        {
          owner: OWNER,
          projectId: PROJECT_ID,
          scope: "organization",
          expiresAt: null
        },
        { csrfToken: CSRF }
      ),
    ApiConfigurationError
  );
  await assert.rejects(
    () =>
      createProjectShareLink(
        client,
        {
          owner: OWNER,
          projectId: PROJECT_ID,
          scope: "anyone",
          expiresAt: "2000-01-01T00:00:00Z"
        },
        { csrfToken: CSRF }
      ),
    ApiConfigurationError
  );
  await assert.rejects(
    () =>
      duplicateProject(
        client,
        {
          owner: OWNER,
          projectId: PROJECT_ID,
          destinationOwner: OWNER,
          slug: "Bad Slug",
          name: "Copy",
          idempotencyKey: "duplicate-request-01"
        },
        { csrfToken: CSRF }
      ),
    ApiConfigurationError
  );
  assert.equal(fetched, false);
}

function duplicatePayload(idempotentRetry: boolean) {
  return {
    project: {
      id: COPY_ID,
      ownerType: "user",
      ownerId: USER_ID,
      slug: "copy",
      name: "Copy",
      state: "active",
      version: 2,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z"
    },
    idempotentRetry
  };
}

function link(state: "active" | "revoked") {
  return {
    id: LINK_ID,
    scope: "organization",
    state,
    createdAt: "2026-12-01T00:00:00Z",
    expiresAt: null,
    revokedAt: null,
    lastAccessedAt: null,
    createdByDisplayName: "Owner"
  };
}

function single(payload: unknown, status = 200, headers?: HeadersInit) {
  return createApiClient({ fetch: async () => json(payload, status, headers) });
}

function json(payload: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(payload, { status, ...(headers === undefined ? {} : { headers }) });
}
