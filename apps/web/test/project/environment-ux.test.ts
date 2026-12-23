import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GET as environmentRoute } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/environment/route.ts";
import { POST as importRoute } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/environment/import/route.ts";
import { DELETE as deleteVariableRoute } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/environment/variables/[name]/route.ts";
import { POST as writeVariableRoute } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/environment/variables/route.ts";
import { GET as runtimeEnvironmentRoute } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/runtime-environment/route.ts";
import { dotenvProblemMessage, parseDotenv } from "../../src/projects/_utils/project-environment.ts";
import { environmentRecord } from "../../src/projects/studio/_utils/studio-environment.ts";
import { parseRequest } from "../../src/runtime/kernel/kernel-frame-protocol.ts";
import { shellEnvironment } from "../../src/runtime/kernel/studio-kernel.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OWNER = "0199ee6c-c777-7000-8000-000000000101";
const PROJECT = "0199ee6c-c777-7000-8000-000000000201";
const CSRF = `nrt_csrf_${"a".repeat(43)}`;

testDotenvParsing();
testKernelShellEnvironment();
await testBffRoutes();
testSourceContracts();
console.log("project environment ux ok");

function testDotenvParsing() {
  const parsed = parseDotenv(
    [
      "# comment",
      "",
      "export API_URL=https://api.example.test # trailing comment",
      "SINGLE='literal \\n $HOME'",
      'DOUBLE="line one\\nline two"',
      'MULTI="first',
      'second"',
      "EMPTY=",
      "HASH_IN_VALUE=abc#def",
      "API_URL=override",
      "\r"
    ].join("\r\n")
  );
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.entries, [
    { name: "SINGLE", value: "literal \\n $HOME" },
    { name: "DOUBLE", value: "line one\nline two" },
    { name: "MULTI", value: "first\nsecond" },
    { name: "EMPTY", value: "" },
    { name: "HASH_IN_VALUE", value: "abc#def" },
    { name: "API_URL", value: "override" }
  ]);

  const problems = parseDotenv(
    'not an assignment\nPATH=/bin\n1BAD=x\nNURITEO_TOKEN=x\nOPEN="never closed\nOK=1'
  ).problems;
  assert.deepEqual(
    problems.map((problem) => [problem.line, problem.reason]),
    [
      [1, "syntax"],
      [2, "reserved"],
      [3, "invalid"],
      [4, "reserved"],
      [5, "unterminated"]
    ]
  );
  assert.equal(
    dotenvProblemMessage({ line: 2, name: "PATH", reason: "reserved" }),
    "2번째 줄 PATH: Studio가 직접 정하는 이름이라 쓸 수 없습니다."
  );
  assert.match(dotenvProblemMessage({ line: 1, reason: "syntax" }), /^1번째 줄: /u);
}

function testKernelShellEnvironment() {
  const env = shellEnvironment([
    { name: "API_URL", value: "a=b" },
    { name: "PATH", value: "/evil" },
    { name: "MULTI", value: "x\ny" }
  ]);
  assert.equal(
    env.filter((entry) => entry.startsWith("PATH=")).length,
    1,
    "a project variable never replaces the kernel's PATH"
  );
  assert.ok(env.includes("API_URL=a=b"));
  assert.ok(env.includes("MULTI=x\ny"));
  assert.ok(env.includes("HOME=/home/user"));
  assert.deepEqual(
    environmentRecord([
      { name: "A", secret: false, value: "1" },
      { name: "B", secret: true, value: "2" }
    ]),
    { A: "1", B: "2" }
  );

  // The frame carries a full-size variable (32 KiB value) to the kernel.
  const large = `BIG=${"x".repeat(32 * 1024)}`;
  const parsed = parseRequest({ op: "terminal-open", id: 1, cols: 80, rows: 24, cwd: "/workspace", env: [large] });
  assert.equal(parsed.op === "terminal-open" ? parsed.env[0] : undefined, large);
  assert.throws(() =>
    parseRequest({
      op: "terminal-open",
      id: 1,
      cols: 80,
      rows: 24,
      cwd: "/workspace",
      env: [`BIG=${"x".repeat(40 * 1024)}`]
    })
  );
}

async function testBffRoutes() {
  process.env.NURITEO_INTERNAL_API_URL = "http://core.internal:8080";
  const received: { method: string; url: string }[] = [];
  globalThis.fetch = async (input, init) => {
    received.push({ method: init?.method ?? "GET", url: String(input) });
    return Response.json({ ok: true }, { headers: { "cache-control": "private, no-store" } });
  };
  const params = <Extra extends Record<string, string> = Record<never, string>>(extra?: Extra) => ({
    params: Promise.resolve({ ownerType: "users", ownerId: OWNER, projectId: PROJECT, ...extra } as {
      ownerType: string;
      ownerId: string;
      projectId: string;
    } & Extra)
  });
  const base = `https://nuriteo.example.test/api/v1/workspaces/users/${OWNER}/projects/${PROJECT}`;
  const core = `http://core.internal:8080/api/v1/workspaces/users/${OWNER}/projects/${PROJECT}`;

  assert.equal((await environmentRoute(get(`${base}/environment`), params())).status, 200);
  assert.equal((await runtimeEnvironmentRoute(get(`${base}/runtime-environment`), params())).status, 200);
  assert.equal(
    (await writeVariableRoute(mutation("POST", `${base}/environment/variables`, "{}"), params())).status,
    200
  );
  assert.equal((await importRoute(mutation("POST", `${base}/environment/import`, "{}"), params())).status, 200);
  assert.equal(
    (
      await deleteVariableRoute(
        mutation("DELETE", `${base}/environment/variables/API_URL`),
        params({ name: "API_URL" })
      )
    ).status,
    200
  );
  assert.deepEqual(received, [
    { method: "GET", url: `${core}/environment` },
    { method: "GET", url: `${core}/runtime-environment` },
    { method: "POST", url: `${core}/environment/variables` },
    { method: "POST", url: `${core}/environment/import` },
    { method: "DELETE", url: `${core}/environment/variables/API_URL` }
  ]);

  received.length = 0;
  for (const name of ["../secrets", "1BAD", "A%2FB", "x".repeat(129)]) {
    const response = await deleteVariableRoute(mutation("DELETE", `${base}/environment/variables/x`), params({ name }));
    assert.equal(response.status, 400, name);
  }
  assert.equal((await environmentRoute(get(`${base}/environment`), params({ ownerType: "teams" }))).status, 400);
  assert.equal((await environmentRoute(get(`${base}/environment?debug=1`), params())).status, 400);
  assert.equal(
    (await writeVariableRoute(mutation("POST", `${base}/environment/variables`, "x".repeat(200 * 1024 + 1)), params()))
      .status,
    413
  );
  assert.equal(received.length, 0, "a rejected route never reaches the core");
}

function testSourceContracts() {
  const settings = "src/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/runtime";
  const component = read(`${settings}/_components/project-environment.tsx`);
  const hook = read(`${settings}/_hooks/use-project-environment.ts`);
  const session = read("src/projects/studio/_components/studio-workspace-session.tsx");
  const studioEnvironment = read("src/projects/studio/_utils/studio-environment.ts");
  assert.match(component, /type="password"/u, "a secret is typed into a masked field");
  assert.match(component, /autoComplete="new-password"/u);
  assert.match(
    component,
    /variable\.kind === "secret"\) return formatMessage\(e\.secretPreview, \{ mask: MASK \}\)/u,
    "a secret is always shown masked"
  );
  assert.match(hook, /readCsrfCredential\(\)/u);
  assert.match(hook, /useExclusiveMutation\(\)/u);
  assert.doesNotMatch(`${component}\n${hook}\n${studioEnvironment}`, /localStorage|sessionStorage|console\./u);
  assert.match(session, /processEnvironment: \(\) => environmentRecord\(processEnvironmentRef\.current\)/u);
  assert.doesNotMatch(
    studioEnvironment,
    /writeText|createText|materialize/u,
    "the Studio never writes the values into the workspace"
  );
  for (const file of [
    "src/projects/_utils/project-zip-export.ts",
    "src/projects/studio/_components/studio-project-download.tsx"
  ]) {
    assert.doesNotMatch(
      read(file),
      /processEnvironment|runtime-environment|getRuntimeEnvironment/u,
      `${file} must not export project environment variables`
    );
  }
}

function get(url: string): Request {
  return new Request(url, { headers: { cookie: "session=safe", host: "nuriteo.example.test" } });
}

function mutation(method: string, url: string, body?: string): Request {
  return new Request(url, {
    method,
    ...(body === undefined ? {} : { body }),
    headers: {
      "content-type": "application/json",
      cookie: "session=safe",
      host: "nuriteo.example.test",
      origin: "https://nuriteo.example.test",
      "x-csrf-token": CSRF
    }
  });
}

function read(relative: string): string {
  return fs.readFileSync(path.join(webRoot, relative), "utf8");
}
