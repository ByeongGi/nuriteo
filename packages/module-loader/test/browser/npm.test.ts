/**
 * The real npm CLI (Node v26.15.1's npm 11.21.3, unmodified) in Chrome, through the kernel's fetch
 * relay and the TLS bridge, against a local HTTPS registry serving real tarballs: no internet.
 * npm runs from the user's PATH through the shell, installs, lists, runs an installed bin with npx,
 * reinstalls with `npm ci`, and uninstalls; a registry the policy does not allow gets a clear 403.
 * Needs dist/npm-image.bin (pnpm build:npm-image) and the openssl command for the test certificate.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { check } from "../report.ts";
import { openSession } from "./harness.ts";
import { startFakeRegistry, untar } from "./npm-registry.ts";
import type { NodeRun, TreeEntry } from "./page.ts";

const IMAGE = path.resolve(import.meta.dirname, "../../../node-layer/dist/npm-image.bin");
if (!fs.existsSync(IMAGE)) throw new Error(`${IMAGE} is missing; run pnpm build:npm-image`);
const HOST = "registry.localhost";
const BLOCKED = "blocked.localhost";
const APP = "/workspace/app";
const ENV = ["HOME=/home/user", "PATH=/home/user/.local/bin:/usr/bin:/bin", "TERM=dumb"];

const registry = await startFakeRegistry(HOST);
const blocked = await startFakeRegistry(BLOCKED);
const session = await openSession(
  { network: { policy: { allow: [HOST], allowPrivateNetwork: true } } },
  {},
  { ignoreHTTPSErrors: true }
);
const { page } = session;
const sh = (command: string): Promise<NodeRun> =>
  page.evaluate(([line, env, cwd]) => window.vk.exec("/bin/sh", ["sh", "-c", line], { cwd, env }), [
    command,
    ENV,
    APP
  ] as const);
const ok = (run: NodeRun, label: string): void =>
  assert.deepEqual(run.status, { kind: "exited", code: 0 }, `${label}:\n${run.stdout}\n${run.stderr}`);

const INSTALLED = ["debug", "ms", "semver"];

/** What npm should place for each of `names`: every file of its tarball, byte for byte. */
function expectedFiles(names: readonly string[] = INSTALLED): Map<string, string> {
  const files = new Map<string, string>();
  for (const pkg of registry.packages.filter((candidate) => names.includes(candidate.name))) {
    for (const [file, { bytes }] of untar(
      fs.readFileSync(path.resolve(import.meta.dirname, "../../../../tests/fixtures/npm-registry/tarballs", pkg.file))
    )) {
      files.set(`${pkg.name}/${file}`, crypto.createHash("sha256").update(bytes).digest("hex"));
    }
  }
  return files;
}

function installedFiles(tree: Record<string, TreeEntry>): Map<string, string> {
  return new Map(
    Object.entries(tree).flatMap(([file, entry]) =>
      entry.kind === "file" && !file.startsWith(".") ? [[file, entry.sha256] as const] : []
    )
  );
}

try {
  const installed = await page.evaluate(() => window.vk.installNpm());
  await page.evaluate((dir) => window.vk.mkdirs(dir), APP);
  const version = await sh("npm --version && npx --version");
  ok(version, "npm and npx from PATH");
  assert.equal(version.stdout, "11.21.3\n11.21.3\n");
  check(
    `npm ${version.stdout.split("\n")[0]} from Node v26.15.1, ${installed.files} files unpacked into ~/.local in ${installed.ms.toFixed(0)} ms, runs from PATH through the shell`
  );

  await page.evaluate(([file, text]) => window.vk.write(file, text), [
    `${APP}/package.json`,
    JSON.stringify(
      { name: "app", version: "1.0.0", private: true, dependencies: { debug: "^4.4.0", semver: "^7.7.0" } },
      null,
      2
    )
  ] as const);
  await page.evaluate(([file, text]) => window.vk.write(file, text), [
    `${APP}/.npmrc`,
    `registry=${registry.url}\n`
  ] as const);
  await page.evaluate(() => window.vk.takeNetEvents());

  const install = await sh("npm install");
  ok(install, "npm install");
  assert.match(install.stdout, /added 3 packages/);
  const tree = await page.evaluate((dir) => window.vk.tree(dir), `${APP}/node_modules`);
  assert.deepEqual(
    installedFiles(tree),
    expectedFiles(),
    "every file of every tarball, byte for byte, and nothing else"
  );
  assert.deepEqual(tree[".bin/semver"], { kind: "link", target: "../semver/bin/semver.js" });
  const lock = JSON.parse(await page.evaluate((file) => window.vk.readText(file), `${APP}/package-lock.json`)) as {
    packages: Record<string, { integrity?: string; resolved?: string }>;
  };
  for (const pkg of registry.packages.filter((candidate) => INSTALLED.includes(candidate.name))) {
    assert.equal(
      lock.packages[`node_modules/${pkg.name}`]?.integrity,
      pkg.integrity,
      `${pkg.name} is locked to its tarball's integrity`
    );
    assert.equal(lock.packages[`node_modules/${pkg.name}`]?.resolved, `${registry.url}${pkg.name}/-/${pkg.file}`);
  }
  const events = await page.evaluate(() => window.vk.takeNetEvents());
  const fetched = events.flatMap((event) => (event.kind === "fetched" ? [event] : []));
  assert.equal(
    fetched.length,
    6,
    `three packuments and three tarballs: ${fetched.map((event) => event.url).join(", ")}`
  );
  check(
    `npm install in ${install.ms.toFixed(0)} ms: ${fetched.length} requests through the TLS bridge, 3 packages placed byte for byte as their tarballs hold them, .bin/semver linked, package-lock.json pins each integrity`
  );

  const sent = registry.requests.map((request) => request.headers);
  for (const name of ["npm-command", "npm-session", "npm-auth-type", "pacote-version", "authorization", "cookie"])
    assert.ok(
      sent.every((headers) => headers[name] === undefined),
      `${name} never leaves the browser`
    );
  assert.ok(
    sent.every((headers) => !String(headers["user-agent"]).startsWith("npm/")),
    "npm's user-agent is not forwarded; the browser sends its own"
  );
  assert.ok(
    registry.requests.every((request) => request.method === "GET"),
    "only GETs reach the registry"
  );
  check(
    "the registry saw only GETs, with no npm-* or pacote-* headers, no credentials, and the browser's user-agent instead of npm's"
  );

  const listed = await sh("npm ls --all");
  ok(listed, "npm ls");
  assert.equal(listed.stdout, `app@1.0.0 ${APP}\n+-- debug@4.4.1\n| \`-- ms@2.1.3\n\`-- semver@7.7.2\n\n`);
  const bin = await sh("npx semver -r '>=7' 7.1.0 6.0.0 && npm exec -- semver 1.2.3");
  ok(bin, "npx of an installed bin");
  assert.equal(bin.stdout, "7.1.0\n1.2.3\n");
  check("npm ls prints the tree; npx and npm exec run the installed semver bin");

  const reinstall = await sh("rm -rf node_modules && npm ci");
  ok(reinstall, "npm ci");
  assert.deepEqual(
    installedFiles(await page.evaluate((dir) => window.vk.tree(dir), `${APP}/node_modules`)),
    expectedFiles()
  );
  const removed = await sh("npm uninstall debug && ls node_modules");
  ok(removed, "npm uninstall");
  assert.equal(
    removed.stdout
      .split("\n")
      .filter((line) => !line.startsWith("removed") && !line.startsWith("up to date") && line.trim() !== "")
      .join(","),
    "semver"
  );
  assert.ok(!(await page.evaluate((file) => window.vk.readText(file), `${APP}/package.json`)).includes("debug"));
  check(
    `npm ci rebuilds the same tree from the lockfile (${reinstall.ms.toFixed(0)} ms, from npm's cache); npm uninstall debug removes debug and ms`
  );

  const scripts = await sh(
    "npm install lifecycle-probe && cd node_modules/lifecycle-probe && cat install.txt postinstall.txt built.json"
  );
  ok(scripts, "a package with install and postinstall scripts");
  assert.equal(
    scripts.stdout.split("\n").slice(-2).join("\n"),
    `installlifecycle-probe postinstall\n${JSON.stringify({ gz: true, sha: crypto.createHash("sha256").update("lifecycle-probe ".repeat(4096)).digest("hex") })}`
  );
  const global = await sh(
    `npm install --global semver --registry=${registry.url} && command -v semver && semver 2.0.0`
  );
  ok(global, "npm install --global");
  assert.equal(global.stdout.split("\n").slice(-3).join("\n"), "/home/user/.local/bin/semver\n2.0.0\n");
  check(
    "install and postinstall scripts run through the shell (node, zlib and crypto in a child process); npm install --global links into ~/.local/bin, which is on PATH"
  );

  const refused = await sh(`npm install left-pad --registry=${blocked.url}`);
  assert.notDeepEqual(refused.status, { kind: "exited", code: 0 });
  assert.match(refused.stderr, /403/);
  assert.match(refused.stderr, /blocked\.localhost is not on the network allowlist/);
  assert.equal(blocked.requests.length, 0, "a refused request never reaches the host");
  const refusals = (await page.evaluate(() => window.vk.takeNetEvents())).filter((event) => event.kind === "blocked");
  assert.ok(
    refusals.length > 0 && refusals.every((event) => event.status === 403),
    "the embedder hears of each refusal"
  );
  check(
    `a registry outside the allowlist: npm fails at once with E403 naming the allowlist (${refused.ms.toFixed(0)} ms), and nothing reaches that host`
  );
} finally {
  await session.close();
  await registry.close();
  await blocked.close();
}
