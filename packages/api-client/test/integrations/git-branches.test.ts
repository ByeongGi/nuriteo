import assert from "node:assert/strict";

import {
  ApiInvalidResponseError,
  commitAndPushGitRemote,
  compareProjectTrees,
  createApiClient,
  createGitBranch,
  createGitPullRequest,
  getProjectChangeFile,
  getProjectComparisonFile,
  isValidGitBranchName,
  listGitBranches,
  listGitPullRequests,
  listProjectChanges,
  revertProjectChanges,
  switchGitBranch
} from "../../src/index.ts";

const PROVIDER_ID = "0199ee6c-c777-7000-8000-000000090001";
const PROJECT_ID = "0199ee6c-c777-7000-8000-000000090003";
const PULL_REQUEST_ID = "0199ee6c-c777-7000-8000-000000090004";
const VERSION_ID = "0199ee6c-c777-7000-8000-000000090005";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const NEXT_SHA = "89abcdef0123456789abcdef0123456789abcdef";
const ETAG = `"git-remote-${SHA}"`;
const CSRF = "nrt_csrf_git-branches";

await branchAndPullRequestContract();
await changesContract();
await rejectsMalformedInputAndResponses();

async function branchAndPullRequestContract(): Promise<void> {
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const queue = [
    json(
      {
        remote: remote(),
        branches: [
          { name: "main", headSha: SHA, current: true },
          { name: "feature/x", headSha: NEXT_SHA, current: false }
        ]
      },
      200,
      { etag: ETAG }
    ),
    json({ ...remote(), branch: "feature/new" }, 201, { etag: ETAG }),
    json(operation("feature/x", NEXT_SHA), 200, { etag: `"git-remote-${NEXT_SHA}"` }),
    json(operation("release", NEXT_SHA), 200, { etag: `"git-remote-${NEXT_SHA}"` }),
    json(pullRequest(), 201),
    json([pullRequest(), { ...pullRequest(), id: "0199ee6c-c777-7000-8000-000000090006", number: 3, state: "merged" }])
  ];
  const client = createApiClient({
    fetch: async (input, init) => {
      calls.push({ input, ...(init === undefined ? {} : { init }) });
      return queue.shift()!;
    }
  });
  const mutation = { csrfToken: CSRF };
  const branches = await listGitBranches(client, PROJECT_ID);
  assert.equal(branches.etag, ETAG);
  assert.deepEqual(
    branches.data.branches.map((branch) => [branch.name, branch.current]),
    [
      ["main", true],
      ["feature/x", false]
    ]
  );
  const created = await createGitBranch(
    client,
    { projectId: PROJECT_ID, etag: ETAG, name: "feature/new", checkout: true },
    mutation
  );
  assert.equal(created.data.branch, "feature/new");
  const switched = await switchGitBranch(
    client,
    { projectId: PROJECT_ID, etag: ETAG, branch: "feature/x", discardChanges: true },
    mutation
  );
  assert.equal(switched.data.remote.branch, "feature/x");
  await commitAndPushGitRemote(
    client,
    { projectId: PROJECT_ID, etag: ETAG, commitMessage: "ship", branch: "release" },
    mutation
  );
  const opened = await createGitPullRequest(
    client,
    { projectId: PROJECT_ID, title: " Add login ", body: "Body", targetBranch: "main" },
    mutation
  );
  assert.equal(opened.data.webUrl, "https://git.example.test/team/project/pull/2");
  const listed = await listGitPullRequests(client, PROJECT_ID);
  assert.deepEqual(
    listed.data.map((item) => item.state),
    ["open", "merged"]
  );

  assert.deepEqual(
    calls.map(({ input, init }) => [init?.method, String(input)]),
    [
      ["GET", `/api/v1/projects/${PROJECT_ID}/git/branches`],
      ["POST", `/api/v1/projects/${PROJECT_ID}/git/branches`],
      ["POST", `/api/v1/projects/${PROJECT_ID}/git/switch`],
      ["POST", `/api/v1/projects/${PROJECT_ID}/git/commit-push`],
      ["POST", `/api/v1/projects/${PROJECT_ID}/git/pull-requests`],
      ["GET", `/api/v1/projects/${PROJECT_ID}/git/pull-requests`]
    ]
  );
  assert.deepEqual(
    calls.slice(1, 4).map(({ init }) => new Headers(init?.headers).get("if-match")),
    [ETAG, ETAG, ETAG]
  );
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), { name: "feature/new", checkout: true });
  assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), { branch: "feature/x", discardChanges: true });
  assert.deepEqual(JSON.parse(String(calls[3]?.init?.body)), { commitMessage: "ship", branch: "release" });
  assert.deepEqual(JSON.parse(String(calls[4]?.init?.body)), {
    title: "Add login",
    body: "Body",
    targetBranch: "main"
  });
  assert.equal(new Headers(calls[4]?.init?.headers).get("x-csrf-token"), CSRF);
}

async function changesContract(): Promise<void> {
  const calls: string[] = [];
  const queue = [
    json({
      base: { kind: "git", branch: "main", commitSha: SHA, versionId: null, versionName: null, createdAt: null },
      files: [
        { path: "src/app.ts", status: "modified", baseBytes: 10, currentBytes: 12, binary: false },
        { path: "logo.png", status: "added", baseBytes: null, currentBytes: 400, binary: true }
      ]
    }),
    json({
      path: "src/app.ts",
      status: "modified",
      base: { kind: "text", text: "a\n\tb" },
      current: { kind: "too_large", text: null }
    }),
    json({ projectVersion: 9 }),
    json({ files: [{ path: "a.txt", status: "deleted", baseBytes: 1, currentBytes: null, binary: false }] }),
    json({
      path: "a.txt",
      status: "deleted",
      base: { kind: "text", text: "x" },
      current: { kind: "absent", text: null }
    }),
    json({
      base: {
        kind: "version",
        branch: null,
        commitSha: null,
        versionId: VERSION_ID,
        versionName: "출시 전",
        createdAt: "2026-10-08T01:00:00Z"
      },
      files: []
    })
  ];
  const client = createApiClient({
    fetch: async (input) => {
      calls.push(String(input));
      return queue.shift()!;
    }
  });
  const changes = await listProjectChanges(client, PROJECT_ID);
  assert.deepEqual(changes.data.base, { kind: "git", branch: "main", commitSha: SHA });
  assert.equal(changes.data.files[1]?.binary, true);
  const file = await getProjectChangeFile(client, { projectId: PROJECT_ID, path: "src/app.ts" });
  assert.equal(file.data.base.text, "a\n\tb");
  assert.equal(file.data.current.kind, "too_large");
  const reverted = await revertProjectChanges(
    client,
    { projectId: PROJECT_ID, etag: ETAG, paths: ["src/app.ts"] },
    { csrfToken: CSRF }
  );
  assert.equal(reverted.data.projectVersion, 9);
  const compared = await compareProjectTrees(client, {
    projectId: PROJECT_ID,
    from: { kind: "version", id: VERSION_ID },
    to: { kind: "current" }
  });
  assert.equal(compared.data[0]?.status, "deleted");
  await getProjectComparisonFile(client, {
    projectId: PROJECT_ID,
    from: { kind: "recovery", id: VERSION_ID },
    to: { kind: "version", id: VERSION_ID },
    path: "a.txt"
  });
  const versionBase = await listProjectChanges(client, PROJECT_ID);
  assert.deepEqual(versionBase.data.base, {
    kind: "version",
    versionId: VERSION_ID,
    versionName: "출시 전",
    createdAt: "2026-10-08T01:00:00Z"
  });

  assert.deepEqual(calls, [
    `/api/v1/projects/${PROJECT_ID}/changes`,
    `/api/v1/projects/${PROJECT_ID}/changes/file?path=src%2Fapp.ts`,
    `/api/v1/projects/${PROJECT_ID}/changes/revert`,
    `/api/v1/projects/${PROJECT_ID}/history/compare?from=version%3A${VERSION_ID}&to=current`,
    `/api/v1/projects/${PROJECT_ID}/history/compare/file?from=recovery%3A${VERSION_ID}&to=version%3A${VERSION_ID}&path=a.txt`,
    `/api/v1/projects/${PROJECT_ID}/changes`
  ]);
}

async function rejectsMalformedInputAndResponses(): Promise<void> {
  const never = createApiClient({
    fetch: async () => {
      throw new Error("must not send");
    }
  });
  for (const name of [
    "",
    "a..b",
    "has space",
    "end.lock",
    "/lead",
    "trail/",
    ".hidden",
    "a[b",
    "a\\b",
    "a@{b",
    "x~1"
  ]) {
    assert.equal(isValidGitBranchName(name), false, name);
  }
  assert.equal(isValidGitBranchName("feature/login-2"), true);
  await assert.rejects(
    createGitBranch(
      never,
      { projectId: PROJECT_ID, etag: ETAG, name: "bad name", checkout: false },
      { csrfToken: CSRF }
    ),
    TypeError
  );
  await assert.rejects(getProjectChangeFile(never, { projectId: PROJECT_ID, path: "../etc/passwd" }), TypeError);
  await assert.rejects(
    revertProjectChanges(never, { projectId: PROJECT_ID, etag: '"project-v1"', paths: ["a"] }, { csrfToken: CSRF }),
    TypeError
  );
  await assert.rejects(
    createGitPullRequest(
      never,
      { projectId: PROJECT_ID, title: "  ", body: "", targetBranch: "main" },
      { csrfToken: CSRF }
    ),
    TypeError
  );

  await assert.rejects(
    listGitPullRequests(single([{ ...pullRequest(), webUrl: "javascript:alert(1)" }]), PROJECT_ID),
    ApiInvalidResponseError
  );
  await assert.rejects(
    listGitBranches(single({ remote: remote(), branches: [] }, { etag: `"git-remote-${NEXT_SHA}"` }), PROJECT_ID),
    ApiInvalidResponseError
  );
  await assert.rejects(
    getProjectChangeFile(
      single({
        path: "a",
        status: "modified",
        base: { kind: "binary", text: "leak" },
        current: { kind: "absent", text: null }
      }),
      { projectId: PROJECT_ID, path: "a" }
    ),
    ApiInvalidResponseError
  );
}

function remote() {
  return {
    projectId: PROJECT_ID,
    providerId: PROVIDER_ID,
    repositoryUrl: "https://git.example.test/team/project.git",
    branch: "main",
    remoteHeadSha: SHA,
    remoteVersion: 1,
    createdAt: "2026-10-08T01:00:00Z",
    updatedAt: "2026-10-08T01:00:00Z"
  };
}

function operation(branch: string, headSha: string) {
  return {
    remote: { ...remote(), branch, remoteHeadSha: headSha },
    previousHeadSha: null,
    headSha,
    changedObjects: 2,
    transferredBytes: 128
  };
}

function pullRequest() {
  return {
    id: PULL_REQUEST_ID,
    number: 2,
    webUrl: "https://git.example.test/team/project/pull/2",
    title: "Add login",
    sourceBranch: "feature/login",
    targetBranch: "main",
    state: "open",
    createdAt: "2026-10-08T01:00:00Z",
    updatedAt: "2026-10-08T01:00:00Z"
  };
}

function single(payload: unknown, headers: HeadersInit = {}) {
  return createApiClient({ fetch: async () => json(payload, 200, headers) });
}

function json(payload: unknown, status = 200, headers: HeadersInit = {}) {
  return Response.json(payload, { status, headers });
}
