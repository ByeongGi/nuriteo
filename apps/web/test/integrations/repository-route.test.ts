import assert from "node:assert/strict";

import { POST as importRepository } from "../../src/app/api/v1/git/repository-imports/route.ts";
import { defaultWorkspace, openRepositoryError } from "../../src/app/(authenticated)/_utils/open-repository.ts";
import {
  parseRepositoryRoute,
  repositoryName,
  repositoryRoutePath,
  suggestedProjectSlug
} from "../../src/app/(authenticated)/_utils/repository-route.ts";
import { safeReturnTo } from "../../src/app/(public)/sign-in/_utils/return-to.ts";
import { ApiError } from "../../src/services/http/api.ts";

import type { Workspace } from "@nuriteo/api-client";

parsesGitHubRoutes();
parsesGitLabRoutes();
rejectsMalformedRoutes();
suggestsNamesAndDefaults();
explainsEveryFailureInKorean();
await forwardsTheImportThroughTheBff();

function parsesGitHubRoutes(): void {
  assert.deepEqual(parseRepositoryRoute("github", ["vercel", "next.js"]), {
    host: "github",
    repository: "vercel/next.js",
    treePath: undefined
  });
  assert.deepEqual(parseRepositoryRoute("github", ["octo", "app.git"]), {
    host: "github",
    repository: "octo/app",
    treePath: undefined
  });
  // Branch names may contain slashes; Core resolves the longest matching ref.
  assert.deepEqual(
    parseRepositoryRoute("github", ["vercel", "next.js", "tree", "canary", "examples", "blog-starter"]),
    {
      host: "github",
      repository: "vercel/next.js",
      treePath: "canary/examples/blog-starter"
    }
  );
  assert.equal(parseRepositoryRoute("github", ["octo", "app", "tree", "v1.0.0"])?.treePath, "v1.0.0");
  assert.equal(parseRepositoryRoute("github", ["octo", "app", "tree", "feature%2Flogin"]), undefined);
  assert.equal(parseRepositoryRoute("github", ["octo", "app", "tree", "%ED%95%9C%EA%B8%80"])?.treePath, "한글");
}

function parsesGitLabRoutes(): void {
  assert.deepEqual(parseRepositoryRoute("gitlab", ["group", "sub", "project"]), {
    host: "gitlab",
    repository: "group/sub/project",
    treePath: undefined
  });
  assert.deepEqual(parseRepositoryRoute("gitlab", ["group", "project", "-", "tree", "main", "docs"]), {
    host: "gitlab",
    repository: "group/project",
    treePath: "main/docs"
  });
}

function rejectsMalformedRoutes(): void {
  for (const segments of [
    ["octo"],
    ["octo", "app", "extra"],
    ["octo", "app", "tree"],
    ["octo", "app", "blob", "main", "README.md"],
    ["octo", ".hidden"],
    ["octo", "app", "tree", ".."],
    ["octo", "app", "tree", "main%5Csrc"],
    ["octo", "app", "tree", "%E0%A4%A"],
    ["oc to", "app"]
  ]) {
    assert.equal(parseRepositoryRoute("github", segments), undefined, segments.join("/"));
  }
  assert.equal(parseRepositoryRoute("gitlab", ["project"]), undefined);
  assert.equal(parseRepositoryRoute("gitlab", ["group", "project", "-"]), undefined);
  assert.equal(parseRepositoryRoute("gitlab", ["group", "project", "-", "merge_requests", "1"]), undefined);
}

function suggestsNamesAndDefaults(): void {
  const route = parseRepositoryRoute("gitlab", ["group", "My_Project", "-", "tree", "main", "src app"])!;
  assert.equal(repositoryName(route), "My_Project");
  assert.equal(suggestedProjectSlug("My_Project"), "my-project");
  assert.equal(suggestedProjectSlug("한글"), "repository");
  const path = repositoryRoutePath(route);
  assert.equal(path, "/gitlab/group/My_Project/-/tree/main/src%20app");
  assert.equal(safeReturnTo(path), path);

  const personal = { ownerType: "user", ownerId: "u", storageScopeId: "personal", displayLabel: "나" } as Workspace;
  const organization = {
    ownerType: "organization",
    ownerId: "o",
    storageScopeId: "org",
    displayLabel: "팀"
  } as Workspace;
  assert.equal(defaultWorkspace([organization, personal]), personal);
  assert.equal(defaultWorkspace([organization]), organization);
  assert.equal(defaultWorkspace([]), undefined);
}

function explainsEveryFailureInKorean(): void {
  const failure = (status: number, code = "HTTP_ERROR") =>
    openRepositoryError(new ApiError(status, "req", { code, title: "", status, detail: "" } as never));
  assert.match(failure(404), /찾을 수 없습니다.*Git 연동/u);
  assert.match(failure(413), /너무 커서/u);
  assert.match(failure(429), /요청 한도/u);
  assert.match(failure(409), /이미 있는 프로젝트 주소/u);
  assert.match(failure(401), /로그인/u);
  assert.match(failure(504, "COMMIT_OUTCOME_UNKNOWN"), /만들어졌을 수 있습니다/u);
  assert.match(openRepositoryError(new Error("offline")), /가져오지 못했습니다/u);
}

async function forwardsTheImportThroughTheBff(): Promise<void> {
  const previousUrl = process.env.NURITEO_INTERNAL_API_URL;
  const previousFetch = globalThis.fetch;
  try {
    process.env.NURITEO_INTERNAL_API_URL = "http://core.internal:8080";
    let upstreamUrl = "";
    let upstreamHeaders = new Headers();
    globalThis.fetch = async (input, init) => {
      upstreamUrl = String(input);
      upstreamHeaders = new Headers(init?.headers);
      return Response.json({ ok: true }, { status: 201 });
    };
    const response = await importRepository(
      new Request("https://nuriteo.example.test/api/v1/git/repository-imports", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "nrt_session=opaque",
          host: "nuriteo.example.test",
          origin: "https://nuriteo.example.test",
          "x-csrf-token": "nrt_csrf_repository"
        },
        body: JSON.stringify({ source: { host: "github", repository: "octo/app" } })
      })
    );
    assert.equal(response.status, 201);
    assert.equal(upstreamUrl, "http://core.internal:8080/api/v1/git/repository-imports");
    assert.equal(upstreamHeaders.get("x-csrf-token"), "nrt_csrf_repository");
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.NURITEO_INTERNAL_API_URL;
    else process.env.NURITEO_INTERNAL_API_URL = previousUrl;
  }
}
