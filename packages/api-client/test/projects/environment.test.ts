import assert from "node:assert/strict";

import {
  ApiConfigurationError,
  ApiInvalidResponseError,
  createApiClient,
  deleteEnvironmentVariable,
  environmentNameProblem,
  getProjectEnvironment,
  getRuntimeEnvironment,
  importEnvironmentVariables,
  writeEnvironmentVariable
} from "../../src/index.ts";
import type { ProjectOwner } from "../../src/index.ts";

const ORGANIZATION_ID = "018f22c4-3cb5-7ac7-b464-8214f90ad21a";
const PROJECT_ID = "018f22c4-3cb8-7f31-b579-f044c9502bb7";
const OWNER: ProjectOwner = { ownerType: "organization", ownerId: ORGANIZATION_ID };
const BASE = `/api/v1/workspaces/organizations/${ORGANIZATION_ID}/projects/${PROJECT_ID}`;
const CSRF = "nrt_csrf_environment-client";
const LIMITS = { maxVariables: 100, maxValueBytes: 32768, maxTotalBytes: 131072 };
const UPDATED = "2026-12-01T00:00:00.123456Z";

await testEnvironmentRequests();
await testSecretValuesAreRefusedInSettingsResponses();
await testRequestValidationFailsBeforeFetch();
testNameRules();

async function testEnvironmentRequests(): Promise<void> {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const environment = {
    canEdit: true,
    items: [
      { name: "API_URL", kind: "plain", value: "https://x.test", updatedAt: UPDATED },
      { name: "TOKEN", kind: "secret", value: null, updatedAt: UPDATED }
    ],
    limits: LIMITS
  };
  const queue = [
    Response.json(environment),
    Response.json(environment),
    Response.json(environment),
    new Response(null, { status: 204 }),
    Response.json({ items: [{ name: "TOKEN", value: "line one\nline two", secret: true }] })
  ];
  const client = createApiClient({
    fetch: async (input, init) => {
      calls.push({ url: String(input), init });
      const response = queue.shift();
      assert.ok(response);
      return response;
    }
  });
  const listed = await getProjectEnvironment(client, { owner: OWNER, projectId: PROJECT_ID });
  assert.equal(listed.data.items[1]?.value, null);
  await writeEnvironmentVariable(
    client,
    { owner: OWNER, projectId: PROJECT_ID, name: "TOKEN", kind: "secret", value: "hunter2" },
    { csrfToken: CSRF }
  );
  await importEnvironmentVariables(
    client,
    { owner: OWNER, projectId: PROJECT_ID, kind: "plain", overwrite: false, items: [{ name: "A", value: "1" }] },
    { csrfToken: CSRF }
  );
  await deleteEnvironmentVariable(client, { owner: OWNER, projectId: PROJECT_ID, name: "A" }, { csrfToken: CSRF });
  const runtime = await getRuntimeEnvironment(client, { owner: OWNER, projectId: PROJECT_ID });
  assert.deepEqual(runtime.data.items, [{ name: "TOKEN", value: "line one\nline two", secret: true }]);

  assert.deepEqual(
    calls.map((call) => [call.init?.method, call.url.replace(/^https?:\/\/[^/]+/u, "")]),
    [
      ["GET", `${BASE}/environment`],
      ["POST", `${BASE}/environment/variables`],
      ["POST", `${BASE}/environment/import`],
      ["DELETE", `${BASE}/environment/variables/A`],
      ["GET", `${BASE}/runtime-environment`]
    ]
  );
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), { name: "TOKEN", kind: "secret", value: "hunter2" });
  assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), {
    kind: "plain",
    overwrite: false,
    items: [{ name: "A", value: "1" }]
  });
  for (const call of calls) {
    assert.equal(new Headers(call.init?.headers).has("x-csrf-token"), call.init?.method !== "GET");
  }
}

async function testSecretValuesAreRefusedInSettingsResponses(): Promise<void> {
  const leaking = {
    canEdit: true,
    items: [{ name: "TOKEN", kind: "secret", value: "leaked", updatedAt: UPDATED }],
    limits: LIMITS
  };
  const client = createApiClient({ fetch: async () => Response.json(leaking) });
  await assert.rejects(getProjectEnvironment(client, { owner: OWNER, projectId: PROJECT_ID }), ApiInvalidResponseError);
  const duplicate = {
    canEdit: false,
    items: [
      { name: "A", kind: "plain", value: null, updatedAt: UPDATED },
      { name: "A", kind: "plain", value: null, updatedAt: UPDATED }
    ],
    limits: LIMITS
  };
  const duplicated = createApiClient({ fetch: async () => Response.json(duplicate) });
  await assert.rejects(
    getProjectEnvironment(duplicated, { owner: OWNER, projectId: PROJECT_ID }),
    ApiInvalidResponseError
  );
}

async function testRequestValidationFailsBeforeFetch(): Promise<void> {
  const client = createApiClient({ fetch: async () => assert.fail("must not fetch") });
  const target = { owner: OWNER, projectId: PROJECT_ID };
  for (const input of [
    { ...target, name: "PATH", kind: "plain" as const, value: "/x" },
    { ...target, name: "1A", kind: "plain" as const, value: "x" },
    { ...target, name: "EMPTY", kind: "secret" as const, value: "" },
    { ...target, name: "BIG", kind: "plain" as const, value: "x".repeat(32 * 1024 + 1) },
    { ...target, name: "NUL", kind: "plain" as const, value: "a\u0000b" }
  ]) {
    await assert.rejects(writeEnvironmentVariable(client, input, { csrfToken: CSRF }), ApiConfigurationError);
  }
  await assert.rejects(
    importEnvironmentVariables(client, { ...target, kind: "plain", overwrite: true, items: [] }, { csrfToken: CSRF }),
    ApiConfigurationError
  );
  await assert.rejects(
    deleteEnvironmentVariable(client, { ...target, name: "../x" }, { csrfToken: CSRF }),
    ApiConfigurationError
  );
}

function testNameRules(): void {
  assert.equal(environmentNameProblem("VITE_API_URL"), undefined);
  assert.equal(environmentNameProblem("_x1"), undefined);
  assert.equal(environmentNameProblem("NODE_OPTIONS"), "reserved");
  assert.equal(environmentNameProblem("NURITEO_X"), "reserved");
  assert.equal(environmentNameProblem("npm_config_x"), "reserved");
  assert.equal(environmentNameProblem("A-B"), "invalid");
  assert.equal(environmentNameProblem(""), "invalid");
}
