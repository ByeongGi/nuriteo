import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ApiError } from "@nuriteo/api-client";

import { forwardProjectChangeRead, forwardProjectGitMutation } from "../../src/lib/api/project-changes-bff.ts";
import {
  changeFailureMessage,
  changeSummary,
  diffSideText,
  unreadableSideMessage
} from "../../src/projects/_utils/project-changes.ts";
import { parseTreeReferenceValue, treeReferenceValue } from "../../src/projects/_utils/project-history.ts";
import { localizeSource } from "../i18n/localized-source.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PROJECT_ID = "0199ee6c-c777-7000-8000-000000090003";
const VERSION_ID = "0199ee6c-c777-7000-8000-000000090004";
const SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ORIGIN = "https://nuriteo.example.test";
const CSRF = "nrt_csrf_git-changes";
const originalFetch = globalThis.fetch;
const originalUrl = process.env.NURITEO_INTERNAL_API_URL;
const context = (projectId = PROJECT_ID) => ({ params: Promise.resolve({ projectId }) });

try {
  process.env.NURITEO_INTERNAL_API_URL = "http://core.internal:8080";
  await forwardsChangeReadsWithOnlyAllowedQuery();
  await rejectsMalformedChangeReads();
  await forwardsFencedGitMutations();
  testChangeCopy();
  testTreeReferenceValues();
  testUiContract();
} finally {
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) delete process.env.NURITEO_INTERNAL_API_URL;
  else process.env.NURITEO_INTERNAL_API_URL = originalUrl;
}

async function forwardsChangeReadsWithOnlyAllowedQuery(): Promise<void> {
  const seen: string[] = [];
  globalThis.fetch = async (input) => {
    seen.push(String(input));
    return Response.json({ ok: true });
  };
  await forwardProjectChangeRead(get(`/api/v1/projects/${PROJECT_ID}/changes`), context(), "/changes", []);
  await forwardProjectChangeRead(
    get(`/api/v1/projects/${PROJECT_ID}/changes/file?path=src%2Fapp.tsx`),
    context(),
    "/changes/file",
    ["path"]
  );
  await forwardProjectChangeRead(
    get(`/api/v1/projects/${PROJECT_ID}/history/compare/file?from=version:${VERSION_ID}&to=current&path=a b.txt`),
    context(),
    "/history/compare/file",
    ["from", "to", "path"]
  );
  assert.deepEqual(seen, [
    `http://core.internal:8080/api/v1/projects/${PROJECT_ID}/changes`,
    `http://core.internal:8080/api/v1/projects/${PROJECT_ID}/changes/file?path=src%2Fapp.tsx`,
    `http://core.internal:8080/api/v1/projects/${PROJECT_ID}/history/compare/file?from=version%3A${VERSION_ID}&to=current&path=a+b.txt`
  ]);
}

async function rejectsMalformedChangeReads(): Promise<void> {
  let dispatched = false;
  globalThis.fetch = async () => {
    dispatched = true;
    return new Response();
  };
  const cases: Array<
    [string, Parameters<typeof forwardProjectChangeRead>[2], Parameters<typeof forwardProjectChangeRead>[3], string?]
  > = [
    ["/changes?extra=1", "/changes", []],
    ["/changes/file", "/changes/file", ["path"]],
    ["/changes/file?path=a&path=b", "/changes/file", ["path"]],
    ["/changes/file?path=a%0Ab", "/changes/file", ["path"]],
    ["/history/compare?from=version:nope&to=current", "/history/compare", ["from", "to"]],
    ["/history/compare?from=current", "/history/compare", ["from", "to"]],
    ["/changes", "/changes", [], "not-a-uuid"]
  ];
  for (const [suffix, upstream, keys, projectId] of cases) {
    const response = await forwardProjectChangeRead(
      get(`/api/v1/projects/${PROJECT_ID}${suffix}`),
      context(projectId),
      upstream,
      keys
    );
    assert.equal(response.status, 400, suffix);
  }
  assert.equal(dispatched, false);
}

async function forwardsFencedGitMutations(): Promise<void> {
  let upstreamUrl = "";
  let upstreamHeaders = new Headers();
  globalThis.fetch = async (input, init) => {
    upstreamUrl = String(input);
    upstreamHeaders = new Headers(init?.headers);
    return Response.json({ ok: true }, { headers: { etag: `"git-remote-${SHA}"` } });
  };
  for (const suffix of ["/git/switch", "/git/branches", "/changes/revert"] as const) {
    const response = await forwardProjectGitMutation(
      post(`/api/v1/projects/${PROJECT_ID}${suffix}`, `"git-remote-${SHA}"`),
      context(),
      suffix
    );
    assert.equal(response.status, 200, suffix);
    assert.equal(upstreamUrl, `http://core.internal:8080/api/v1/projects/${PROJECT_ID}${suffix}`);
    assert.equal(upstreamHeaders.get("if-match"), `"git-remote-${SHA}"`);
    assert.equal(upstreamHeaders.get("x-csrf-token"), CSRF);
    assert.equal(upstreamHeaders.get("authorization"), null);
  }
  let dispatched = false;
  globalThis.fetch = async () => {
    dispatched = true;
    return new Response();
  };
  const wrongEtag = await forwardProjectGitMutation(
    post(`/api/v1/projects/${PROJECT_ID}/git/switch`, '"project-v2"'),
    context(),
    "/git/switch"
  );
  assert.equal(wrongEtag.status, 428);
  const crossOrigin = await forwardProjectGitMutation(
    post(`/api/v1/projects/${PROJECT_ID}/changes/revert`, `"git-remote-${SHA}"`, "https://attacker.example.test"),
    context(),
    "/changes/revert"
  );
  assert.equal(crossOrigin.status, 403);
  assert.equal(dispatched, false);
}

function testChangeCopy(): void {
  assert.equal(changeSummary([]), "변경된 파일이 없습니다.");
  assert.equal(
    changeSummary([
      { path: "a", status: "modified", baseBytes: 1, currentBytes: 2, binary: false },
      { path: "b", status: "added", baseBytes: null, currentBytes: 2, binary: false },
      { path: "c", status: "modified", baseBytes: 1, currentBytes: 2, binary: false }
    ]),
    "파일 3개 변경 · 수정 2 · 추가 1"
  );
  assert.equal(diffSideText({ kind: "absent", text: null }), "");
  assert.equal(diffSideText({ kind: "text", text: "x\n" }), "x\n");
  assert.equal(diffSideText({ kind: "binary", text: null }), undefined);
  assert.match(
    unreadableSideMessage({ kind: "binary", text: null }, { kind: "absent", text: null }) ?? "",
    /바이너리/u
  );
  assert.match(unreadableSideMessage({ kind: "text", text: "" }, { kind: "too_large", text: null }) ?? "", /256 KiB/u);
  assert.equal(unreadableSideMessage({ kind: "text", text: "" }, { kind: "absent", text: null }), undefined);
  assert.match(changeFailureMessage(new ApiError(409, "conflict", undefined)), /서버 저장본이 바뀌었습니다/u);
}

function testTreeReferenceValues(): void {
  assert.equal(treeReferenceValue({ kind: "current" }), "current");
  assert.equal(treeReferenceValue({ kind: "version", id: VERSION_ID }), `version:${VERSION_ID}`);
  assert.deepEqual(parseTreeReferenceValue(`recovery:${VERSION_ID}`), { kind: "recovery", id: VERSION_ID });
  assert.equal(parseTreeReferenceValue("branch:main"), undefined);
}

function testUiContract(): void {
  const panel = read("src/projects/_components/project-git-panel.tsx");
  assert.match(panel, /<ProjectGitWorkflow/u);
  assert.match(panel, /name="branch"/u);
  const workflow = localizeSource(read("src/projects/_components/project-git-workflow.tsx"));
  for (const text of [
    "변경 사항",
    "브랜치 만들기",
    "변경을 버리고 전환",
    "합칠 대상 브랜치",
    "병합됨",
    "이 파일 되돌리기"
  ]) {
    assert.ok(
      workflow.includes(text) ||
        localizeSource(read("src/projects/_components/project-changes-view.tsx")).includes(text) ||
        // Pull request state labels are looked up by state, so they live only in the dictionary.
        read("src/i18n/messages/areas/git-workflow.ts").includes(text),
      text
    );
  }
  assert.match(workflow, /rel="noopener noreferrer"/u);
  const hook = read("src/projects/_hooks/use-project-git-workflow.ts");
  assert.match(hook, /uncommittedCount > 0/u, "switch asks before discarding uncommitted server changes");
  assert.match(hook, /discardChanges/u);
  const diff = read("src/projects/_components/project-diff-editor.tsx");
  assert.match(diff, /renderSideBySide: layout === "side-by-side"/u);
  assert.match(diff, /readOnly: true/u);
  assert.match(read("src/projects/_components/project-changes-view.tsx"), /ssr: false/u);
  const history = localizeSource(read("src/projects/_components/project-history-panel.tsx"));
  assert.match(history, /버전 비교/u);
  assert.match(history, /onCompare=\{compareWithCurrent\}/u);
  // Action labels live in the admin dictionary; the copy helper looks them up by code.
  const audit = read("src/i18n/messages/areas/admin/audit-log.ts");
  for (const code of ["git.branch_created", "git.branch_switched", "git.changes_reverted", "git.pull_request_created"])
    assert.ok(audit.includes(`"${code}"`), code);
  for (const route of [
    "src/app/api/v1/projects/[projectId]/git/branches/route.ts",
    "src/app/api/v1/projects/[projectId]/git/switch/route.ts",
    "src/app/api/v1/projects/[projectId]/git/pull-requests/route.ts",
    "src/app/api/v1/projects/[projectId]/changes/route.ts",
    "src/app/api/v1/projects/[projectId]/changes/file/route.ts",
    "src/app/api/v1/projects/[projectId]/changes/revert/route.ts",
    "src/app/api/v1/projects/[projectId]/history/compare/route.ts",
    "src/app/api/v1/projects/[projectId]/history/compare/file/route.ts"
  ])
    assert.match(read(route), /export const dynamic = "force-dynamic"/u, route);
}

function get(pathAndQuery: string): Request {
  return new Request(`${ORIGIN}${pathAndQuery}`, {
    headers: { cookie: "nrt_session=opaque", host: "nuriteo.example.test" }
  });
}

function post(pathname: string, etag: string, origin = ORIGIN): Request {
  return new Request(`${ORIGIN}${pathname}`, {
    body: JSON.stringify({ branch: "main" }),
    headers: {
      authorization: "Bearer browser-secret-must-not-forward",
      cookie: "nrt_session=opaque",
      host: "nuriteo.example.test",
      origin,
      "content-type": "application/json",
      "if-match": etag,
      "x-csrf-token": CSRF
    },
    method: "POST"
  });
}

function read(relativePath: string): string {
  return fs.readFileSync(path.join(webRoot, relativePath), "utf8");
}
