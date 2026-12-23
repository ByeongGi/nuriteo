// `nuriteo-install` (src/install-snapshot.ts) on the host's file system, with a stand-in for npm:
// the key and what changes it, a first install that leaves a hard-linked snapshot, a second run
// that skips npm, a deleted node_modules restored from the snapshot, a changed package.json or
// lockfile that installs again, a missing package that is not skipped, and pruning.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  findSnapshot,
  INSTALLING,
  installKey,
  installUnfinished,
  KEEP_SNAPSHOTS,
  linkTree,
  MARKER,
  markedKey,
  npmVersion,
  prune,
  removeUnfinishedSwc,
  removeUnrecordedPackages,
  restoreSnapshot,
  runInstall,
  saveSnapshot,
  SNAPSHOT_FORMAT
} from "../src/install-snapshot.ts";
import type { InstallInputs } from "../src/install-snapshot.ts";

const base: InstallInputs = {
  platform: "linux",
  arch: "wasm32",
  node: "26.15.1",
  npm: "11.21.3",
  manifest: Buffer.from("{}"),
  lockfile: Buffer.from("{}"),
  npmrc: undefined
};
const key = installKey(base);
assert.match(key, /^[0-9a-f]{64}$/u);
assert.equal(installKey({ ...base }), key, "the same inputs give the same key");
for (const [field, changed] of Object.entries({
  platform: "darwin",
  arch: "arm64",
  node: "26.15.2",
  npm: "11.22.0",
  manifest: Buffer.from('{"a":1}'),
  lockfile: Buffer.from('{"b":1}'),
  npmrc: Buffer.from("")
})) {
  assert.notEqual(installKey({ ...base, [field]: changed }), key, `${field} is part of the key`);
}
// Length prefixes: moving bytes between fields is a different key.
assert.notEqual(
  installKey({ ...base, manifest: Buffer.from("{}{"), lockfile: Buffer.from("}") }),
  installKey({ ...base, manifest: Buffer.from("{}"), lockfile: Buffer.from("{}") })
);
assert.equal(SNAPSHOT_FORMAT, 2);
console.log("  ok the install key covers package.json, the lockfile, .npmrc, platform, Node and npm");

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-install-"));
const project = path.join(scratch, "workspace");
const home = path.join(scratch, "home");
const root = path.join(home, ".cache/nuriteo/install-snapshots");
fs.mkdirSync(project);
fs.mkdirSync(home);

// A PATH with an `npm` whose package.json says its version, as the npm image lays it out.
const npmRoot = path.join(scratch, "lib/node_modules/npm");
fs.mkdirSync(path.join(npmRoot, "bin"), { recursive: true });
fs.writeFileSync(path.join(npmRoot, "package.json"), JSON.stringify({ name: "npm", version: "11.21.3" }));
fs.writeFileSync(path.join(npmRoot, "bin/npm-cli.js"), "");
fs.mkdirSync(path.join(scratch, "bin"));
fs.symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", path.join(scratch, "bin/npm"));
const PATH = [path.join(scratch, "nothing-here"), path.join(scratch, "bin")].join(path.delimiter);
assert.equal(npmVersion(PATH), "11.21.3");
assert.equal(npmVersion(""), "unknown");

type Dependencies = Record<string, string>;
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
/** What npm does here: lays out each dependency with a bin link, and writes the lockfile. */
const npmRuns: string[][] = [];
let npmStatus = 0;
/** As npm does, a package whose directory already has the right package.json is left as it is, and one no longer needed is pruned. */
function fakeNpm(args: readonly string[]): number {
  npmRuns.push([...args]);
  if (npmStatus !== 0) return npmStatus;
  const manifest = JSON.parse(fs.readFileSync(path.join(project, "package.json"), "utf8")) as {
    dependencies: Dependencies;
  };
  const packages: Record<string, unknown> = { "": { dependencies: manifest.dependencies } };
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    packages[`node_modules/${name}`] = { version };
    if (fs.existsSync(path.join(project, "node_modules", name, "package.json"))) continue;
    write(
      path.join(project, "node_modules", name, "package.json"),
      JSON.stringify({ name, version, bin: `${name}.js` })
    );
    write(path.join(project, "node_modules", name, `${name}.js`), `console.log("${name}@${version}")\n`);
    fs.mkdirSync(path.join(project, "node_modules/.bin"), { recursive: true });
    fs.rmSync(path.join(project, "node_modules/.bin", name), { force: true });
    fs.symlinkSync(`../${name}/${name}.js`, path.join(project, "node_modules/.bin", name));
  }
  for (const entry of fs.readdirSync(path.join(project, "node_modules"), { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith(".") && !(entry.name in manifest.dependencies))
      fs.rmSync(path.join(project, "node_modules", entry.name), { recursive: true });
  }
  packages["node_modules/fsevents"] = { version: "2.3.3", optional: true };
  write(path.join(project, "package-lock.json"), `${JSON.stringify({ lockfileVersion: 3, packages }, null, 2)}\n`);
  write(path.join(project, "node_modules/.package-lock.json"), JSON.stringify({ packages }));
  return 0;
}
const logs: string[] = [];
const run = (args: readonly string[] = []): Promise<number> =>
  runInstall(args, {
    cwd: project,
    env: { HOME: home, PATH },
    log: (line) => logs.push(line),
    npmInstall: async (npmArgs) => fakeNpm(npmArgs)
  });
const manifest = (dependencies: Dependencies): void =>
  write(path.join(project, "package.json"), JSON.stringify({ name: "app", dependencies }));

try {
  // First run: no lockfile yet, so npm installs; then a snapshot of what it laid out.
  manifest({ react: "19.3.1", vite: "8.0.0" });
  assert.equal(await run(), 0);
  assert.equal(npmRuns.length, 1);
  const first = markedKey(project);
  assert.ok(first !== undefined);
  const snapshot = findSnapshot(root, first);
  assert.ok(snapshot !== undefined && snapshot.files >= 4);
  const installed = fs.statSync(path.join(project, "node_modules/react/package.json"));
  assert.equal(
    fs.statSync(path.join(root, first, "node_modules/react/package.json")).ino,
    installed.ino,
    "the snapshot shares the installed file's inode"
  );
  assert.ok(installed.nlink >= 2);
  assert.equal(
    fs.readlinkSync(path.join(root, first, "node_modules/.bin/react")),
    "../react/react.js",
    "links are kept as links"
  );
  assert.match(logs.at(-1) ?? "", /설치 스냅샷 [0-9a-f]{12}을 남겼습니다/u);
  console.log("  ok a first install runs npm and leaves a hard-linked snapshot keyed by the result");

  // Reopened, nothing changed: npm does not run.
  assert.equal(await run(), 0);
  assert.equal(npmRuns.length, 1);
  assert.match(logs.at(-1) ?? "", /설치를 건너뜁니다/u);
  // Tool caches in node_modules are not part of the install and do not stop a skip.
  write(path.join(project, "node_modules/.vite/deps/react.js"), "prebundled");
  assert.equal(await run(), 0);
  assert.equal(npmRuns.length, 1);
  console.log("  ok a run with the same package.json and lockfile skips npm");

  // node_modules deleted: restored from the snapshot, without npm.
  fs.rmSync(path.join(project, "node_modules"), { recursive: true });
  assert.equal(await run(), 0);
  assert.equal(npmRuns.length, 1);
  assert.match(logs.at(-1) ?? "", /되살렸습니다/u);
  assert.equal(fs.readFileSync(path.join(project, "node_modules/vite/vite.js"), "utf8"), 'console.log("vite@8.0.0")\n');
  assert.equal(fs.readlinkSync(path.join(project, "node_modules/.bin/vite")), "../vite/vite.js");
  assert.equal(markedKey(project), first);
  assert.ok(!fs.existsSync(path.join(project, "node_modules/.vite")), "the snapshot left the prebundle cache out");
  console.log("  ok a deleted node_modules comes back from the snapshot without npm");

  // A package removed by hand: the record still matches, but the tree is not whole, so npm runs.
  fs.rmSync(path.join(project, "node_modules/react"), { recursive: true });
  assert.equal(await run(), 0);
  assert.equal(npmRuns.length, 1, "a matching snapshot restores the missing package");
  assert.ok(fs.existsSync(path.join(project, "node_modules/react/package.json")));

  // package.json changes: a new key, so npm installs and a second snapshot is kept.
  manifest({ react: "19.3.1", vite: "8.0.0", zod: "4.0.0" });
  assert.equal(await run(), 0);
  assert.equal(npmRuns.length, 2);
  const second = markedKey(project);
  assert.ok(second !== undefined && second !== first);
  assert.ok(findSnapshot(root, second) !== undefined && findSnapshot(root, first) !== undefined);

  // Back to the first package.json and lockfile (a branch switched back): the first snapshot, no npm.
  manifest({ react: "19.3.1", vite: "8.0.0" });
  fakeNpm([]);
  npmRuns.pop();
  assert.equal(markedKey(project), second);
  assert.equal(await run(), 0);
  assert.equal(npmRuns.length, 2);
  assert.equal(markedKey(project), first);
  assert.ok(!fs.existsSync(path.join(project, "node_modules/zod")), "the restored tree is the first one, without zod");
  console.log("  ok a changed package.json installs again; switching back restores the earlier snapshot");

  // Arguments go to npm as they are, and a failing npm leaves no snapshot.
  assert.equal(await run(["--no-save", "left-pad"]), 0);
  assert.deepEqual(npmRuns.at(-1), ["--no-save", "left-pad"]);
  npmStatus = 1;
  fs.rmSync(path.join(project, "node_modules"), { recursive: true });
  fs.rmSync(root, { recursive: true });
  assert.equal(await run(), 1);
  assert.ok(!fs.existsSync(path.join(project, "node_modules", MARKER)));
  npmStatus = 0;
  console.log("  ok arguments reach npm, and npm's failure is the program's");

  // Next.js never downloads SWC into a directory that exists, so one an interrupted download left goes.
  const swc = path.join(project, "node_modules/next/wasm/@next/swc-wasm-nodejs");
  assert.equal(removeUnfinishedSwc(project), 0, "a project without Next.js has nothing to clean");
  fs.mkdirSync(swc, { recursive: true });
  assert.equal(await run(), 0);
  assert.ok(!fs.existsSync(swc), "an empty directory is removed before the dev server starts");
  for (const file of ["package.json", "wasm.js", "wasm_bg.wasm"]) write(path.join(swc, file), "x");
  assert.equal(removeUnfinishedSwc(project), 0);
  assert.ok(fs.existsSync(path.join(swc, "wasm_bg.wasm")), "a whole package stays");
  fs.rmSync(path.join(project, "node_modules/next"), { recursive: true });
  fs.rmSync(root, { recursive: true });
  console.log("  ok an SWC download that was cut short is cleaned up, a finished one is kept");

  // A reload cut the first install short: react has its package.json but not its code.
  const code = path.join(project, "node_modules/react/react.js");
  const halfInstalled = (): void => {
    fs.rmSync(path.join(project, "node_modules"), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    write(path.join(project, "node_modules/react/package.json"), JSON.stringify({ name: "react", version: "19.3.1" }));
  };
  halfInstalled();
  assert.ok(installUnfinished(project), "npm's hidden lockfile is missing");
  assert.equal(await run(), 0);
  assert.ok(fs.existsSync(code), "the half-unpacked package was installed again");
  assert.ok(
    fs.existsSync(path.join(root, markedKey(project) ?? "", "node_modules/react/react.js")),
    "and the snapshot has all of it"
  );
  assert.ok(!installUnfinished(project));

  // The same over a tree that was whole before, whose hidden lockfile is still there: npm ended by SIGINT.
  fs.rmSync(root, { recursive: true });
  manifest({ react: "19.3.1", vite: "8.0.0", zod: "4.0.0" });
  npmStatus = 130;
  assert.equal(await run(), 130);
  npmStatus = 0;
  fs.rmSync(code);
  assert.ok(
    fs.existsSync(path.join(project, "node_modules/.package-lock.json")) &&
      fs.existsSync(path.join(project, "node_modules", INSTALLING))
  );
  assert.equal(await run(), 0);
  assert.ok(fs.existsSync(code));
  assert.ok(
    !fs.existsSync(path.join(project, "node_modules", INSTALLING)) &&
      !fs.existsSync(path.join(root, markedKey(project) ?? "", "node_modules", INSTALLING))
  );
  // npm exits 1 for a signal as for a failure; the program tells them apart by the signal it got itself.
  const interruptedNpm = path.join(scratch, "interrupted");
  write(path.join(interruptedNpm, "npm"), "#!/bin/sh\necho started\ntrap 'exit 1' INT\nwhile :; do sleep 0.1; done\n");
  fs.chmodSync(path.join(interruptedNpm, "npm"), 0o755);
  const tool = spawn(process.execPath, [path.resolve(import.meta.dirname, "../src/install-snapshot-main.ts")], {
    cwd: project,
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, HOME: home, PATH: `${interruptedNpm}:${process.env["PATH"] ?? ""}` }
  });
  manifest({ react: "19.3.1", vite: "8.0.0", zod: "4.1.0" });
  await once(tool.stdout, "data");
  process.kill(-(tool.pid ?? assert.fail("no pid")), "SIGINT");
  assert.deepEqual(await once(tool, "exit"), [130, null]);
  assert.ok(installUnfinished(project), "the interrupted install is marked");
  assert.equal(await run(), 0);
  // An npm that failed by itself rolled back, so what was installed stays.
  manifest({ react: "19.3.1", vite: "8.0.0", "no-such-package": "1.0.0" });
  npmStatus = 1;
  assert.equal(await run(), 1);
  npmStatus = 0;
  assert.ok(!installUnfinished(project) && fs.existsSync(code));
  manifest({ react: "19.3.1", vite: "8.0.0" });
  assert.equal(await run(), 0);
  console.log("  ok an install that was cut short starts over instead of keeping half-unpacked packages");

  // `npm install` typed in the terminal over this whole tree, cut short: zod and a newer react
  // unpacked in part, neither yet in npm's hidden lockfile, which npm writes when it finishes.
  assert.deepEqual(removeUnrecordedPackages(project), [], "a finished install's packages are all recorded");
  write(path.join(project, "node_modules/zod/package.json"), JSON.stringify({ name: "zod", version: "4.1.0" }));
  // npm unpacks into new files, never through the snapshot's hard links.
  fs.rmSync(path.join(project, "node_modules/react"), { recursive: true });
  write(path.join(project, "node_modules/react/package.json"), JSON.stringify({ name: "react", version: "19.4.0" }));
  // What npm itself does not install stays: dot-directories tools write, and links.
  write(path.join(project, "node_modules/.vite/deps/x.js"), "");
  fs.symlinkSync("../src", path.join(project, "node_modules/local-link"));
  assert.deepEqual(removeUnrecordedPackages(project), ["node_modules/react", "node_modules/zod"]);
  assert.ok(
    fs.existsSync(path.join(project, "node_modules/.vite/deps/x.js")) &&
      fs.lstatSync(path.join(project, "node_modules/local-link")).isSymbolicLink()
  );
  fs.rmSync(path.join(project, "node_modules/local-link"));
  // A git or file dependency may have no version; npm records it without one, and it stays.
  const lockPath = path.join(project, "node_modules/.package-lock.json");
  const lockText = fs.readFileSync(lockPath, "utf8");
  const lock = JSON.parse(lockText) as { packages: Record<string, unknown> };
  lock.packages["node_modules/from-git"] = { resolved: "git+https://example.test/from-git.git" };
  fs.writeFileSync(lockPath, JSON.stringify(lock));
  write(path.join(project, "node_modules/from-git/package.json"), JSON.stringify({ name: "from-git" }));
  // A recorded package whose package.json was cut off is damage.
  lock.packages["node_modules/cut-off"] = { version: "1.0.0" };
  fs.writeFileSync(lockPath, JSON.stringify(lock));
  write(path.join(project, "node_modules/cut-off/package.json"), '{"name": "cut-');
  assert.deepEqual(removeUnrecordedPackages(project), ["node_modules/cut-off"]);
  assert.ok(fs.existsSync(path.join(project, "node_modules/from-git/package.json")));
  fs.rmSync(path.join(project, "node_modules/from-git"), { recursive: true });
  fs.writeFileSync(lockPath, lockText);
  // The same through the program: the recorded tree comes back.
  write(path.join(project, "node_modules/zod/package.json"), JSON.stringify({ name: "zod", version: "4.1.0" }));
  write(path.join(project, "node_modules/react/package.json"), JSON.stringify({ name: "react", version: "19.4.0" }));
  const npmBefore = npmRuns.length;
  assert.equal(await run(), 0);
  assert.match(logs.join("\n"), /끝나지 않은 npm 실행이 남긴 패키지를 지웠습니다: react, zod/u);
  assert.equal(npmRuns.length, npmBefore, "the snapshot of the recorded tree put react back");
  assert.ok(fs.existsSync(code) && !fs.existsSync(path.join(project, "node_modules/zod")));
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(project, "node_modules/react/package.json"), "utf8")).version,
    "19.3.1"
  );
  console.log(
    "  ok packages an npm run cut short unpacked over a finished tree are removed, and the recorded tree comes back"
  );

  // A snapshot missing files (its removal was cut short) is discarded, never restored in part.
  const partial = markedKey(project) ?? assert.fail("no key");
  fs.rmSync(path.join(root, partial, "node_modules/vite/vite.js"));
  fs.rmSync(path.join(project, "node_modules/react"), { recursive: true });
  const runsBefore = npmRuns.length;
  assert.equal(restoreSnapshot(project, root, partial), undefined);
  assert.ok(!fs.existsSync(path.join(root, partial)), "the partial snapshot is gone");
  assert.ok(fs.existsSync(path.join(project, "node_modules/vite/vite.js")), "node_modules was not replaced by it");
  fs.mkdirSync(path.join(project, ".node_modules.restoring-1"));
  assert.equal(await run(), 0);
  assert.equal(npmRuns.length, runsBefore + 1, "npm installs instead");
  assert.ok(fs.existsSync(code));
  assert.deepEqual(
    fs.readdirSync(project).filter((name) => name.startsWith(".node_modules.")),
    [],
    "what an interrupted restore left is removed"
  );
  console.log("  ok a snapshot with missing files is discarded and npm installs");
  fs.rmSync(root, { recursive: true });

  // Pruning keeps the most recently used snapshots and clears half-built ones.
  fs.mkdirSync(root, { recursive: true });
  fakeNpm([]);
  for (let at = 0; at < KEEP_SNAPSHOTS + 2; at += 1)
    saveSnapshot(project, root, `${String(at).padStart(64, "0")}`, 1000 + at);
  fs.mkdirSync(path.join(root, ".building-dead-1"));
  prune(root);
  assert.deepEqual(
    fs.readdirSync(root).sort(),
    Array.from({ length: KEEP_SNAPSHOTS }, (_value, at) => String(at + 2).padStart(64, "0"))
  );
  console.log("  ok snapshots are pruned to the most recently used");

  // linkTree refuses to merge into an existing directory, so a restore never mixes two trees.
  assert.throws(() => linkTree(path.join(project, "node_modules"), path.join(project, "node_modules")), /EEXIST/u);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
console.log("install snapshot tests ok");
