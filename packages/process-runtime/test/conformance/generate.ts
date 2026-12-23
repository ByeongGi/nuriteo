/**
 * Records the reference answers: runs every case of the named groups (default: all) under dash and
 * GNU tools in a Debian container and writes `expected/<group>.json`. Needs podman; CI does not run
 * this, it compares against the checked-in files.
 *
 *   node packages/process-runtime/test/conformance/generate.ts [group...]
 *
 * CONFORMANCE_WORK names a scratch directory (default: a fresh one under the OS temp dir).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { caseHash, caseId, caseStdin, EXPECTED_DIR, loadGroups } from "./cases.ts";
import type { Expected, ExpectedFile } from "./cases.ts";
import { CASE_ROOT, ENV, HOME, MTIME, TREE } from "./tree.ts";

const IMAGE = "docker.io/library/debian:bookworm-slim";
const HOSTNAME = "nuriteo";
/** The reference VM labels every file for SELinux, so GNU `ls -l` marks each mode with `.`; the kernel has no security contexts. */
const SELINUX_MARK = /(^|\s)([-bcdlps][-r][-w][-xsS][-r][-w][-xsS][-r][-w][-xtT])\.(?= )/gm;

const work = process.env["CONFORMANCE_WORK"] ?? fs.mkdtempSync(path.join(os.tmpdir(), "conformance-"));
/** Removes a previous run's tree, whose read-only directory must be writable again first. */
function clear(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o755);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

clear(work);
const treeDir = path.join(work, "tree");
const casesDir = path.join(work, "cases");
fs.mkdirSync(treeDir, { recursive: true });
fs.mkdirSync(casesDir, { recursive: true });

/** Builds the tree on the host: entries, then modes and times, directories last so writing into them does not move their mtime. */
function materialize(root: string): void {
  for (const entry of TREE) {
    const target = path.join(root, entry.path);
    if (entry.kind === "dir") fs.mkdirSync(target, { recursive: true });
    else if (entry.kind === "file") fs.writeFileSync(target, entry.data);
    else fs.symlinkSync(entry.target, target);
  }
  const dirs = TREE.filter((entry) => entry.kind === "dir").sort((a, b) => b.path.length - a.path.length);
  for (const entry of [...TREE.filter((entry) => entry.kind !== "dir"), ...dirs]) {
    const target = path.join(root, entry.path);
    if (entry.kind === "symlink") {
      fs.lutimesSync(target, MTIME, MTIME);
      continue;
    }
    const mtime = entry.mtime ?? MTIME;
    fs.utimesSync(target, mtime, mtime);
    fs.chmodSync(target, entry.mode ?? (entry.kind === "dir" ? 0o755 : 0o644));
  }
  fs.utimesSync(root, MTIME, MTIME);
}

materialize(treeDir);

const groups = await loadGroups(process.argv.slice(2));
const ids = new Map<string, { readonly group: string; readonly name: string; readonly hash: string }>();
for (const group of groups) {
  for (const entry of group.cases) {
    const id = caseId(group.name, entry);
    fs.mkdirSync(path.join(casesDir, id));
    fs.writeFileSync(path.join(casesDir, id, "script"), entry.script);
    if (entry.stdin !== undefined || entry.stdinBase64 !== undefined)
      fs.writeFileSync(path.join(casesDir, id, "stdin"), caseStdin(entry));
    fs.writeFileSync(path.join(casesDir, id, "shell"), entry.shell ?? "sh");
    if (entry.tty === true) fs.writeFileSync(path.join(casesDir, id, "tty"), "");
    ids.set(id, { group: group.name, name: entry.name, hash: caseHash(entry) });
  }
}

const env = Object.entries(ENV)
  .map(([name, value]) => `${name}=${value}`)
  .join(" ");
fs.writeFileSync(
  path.join(work, "run.sh"),
  `set -u
mkdir -p ${HOME} ${CASE_ROOT}
printf '@@REFERENCE %s\\n' "$(dpkg-query -W -f '\${Package} \${Version}, ' dash coreutils grep sed findutils diffutils tar gzip)"
cd /work/cases
for id in *; do
  w=${CASE_ROOT}/$id
  mkdir "$w" && cp -a /work/tree/. "$w/"
  in=/dev/null
  [ -f "/work/cases/$id/stdin" ] && in=/work/cases/$id/stdin
  s=$(cat "/work/cases/$id/script"; printf x)
  s=\${s%x}
  shell=$(cat "/work/cases/$id/shell")
  if [ -f "/work/cases/$id/tty" ]; then
    # script(1) gives the case a fresh pty as its controlling terminal on fd 0; the inner shell
    # moves stdout and stderr back to files before running the case.
    (cd "$w" && exec env -i ${env} CASE_SHELL="$shell" CASE_SCRIPT="$s" timeout -k 2 10 script -qec 'sh=$CASE_SHELL s=$CASE_SCRIPT; unset CASE_SHELL CASE_SCRIPT; exec "$sh" -c "$s" >/tmp/o 2>/tmp/e' /dev/null) </dev/null >/dev/null 2>&1
  else
    (cd "$w" && exec env -i ${env} timeout -k 2 10 "$shell" -c "$s") <"$in" >/tmp/o 2>/tmp/e
  fi
  printf '@@CASE %s %s\\n' "$id" "$?"
  base64 -w0 /tmp/o
  printf '\\n'
  base64 -w0 /tmp/e
  printf '\\n'
done
`
);

const result = spawnSync(
  "podman",
  [
    "run",
    "--rm",
    "--user",
    "1000:1000",
    "--hostname",
    HOSTNAME,
    "-v",
    `${work}:/work:ro`,
    "--tmpfs",
    "/tmp:rw,exec,mode=1777",
    IMAGE,
    "sh",
    "/work/run.sh"
  ],
  { encoding: "utf8", maxBuffer: 1 << 30 }
);
if (result.status !== 0) throw new Error(`podman exited ${result.status}: ${result.stderr}`);

const lines = result.stdout.split("\n");
const reference = (lines.shift() ?? "").replace(/^@@REFERENCE /, "").replace(/, $/, "");
const answers = new Map<string, Map<string, Expected>>();
for (let at = 0; at + 2 < lines.length; at += 3) {
  const header = /^@@CASE (\S+) (\d+)$/.exec(lines[at] ?? "");
  if (header === null) throw new Error(`unexpected line ${JSON.stringify(lines[at])}`);
  const [, id = "", status = ""] = header;
  const known = ids.get(id);
  if (known === undefined) throw new Error(`unknown case ${id}`);
  const stdout = Buffer.from(lines[at + 1] ?? "", "base64");
  const stderr = Buffer.from(lines[at + 2] ?? "", "base64").toString("utf8");
  const text = stdout.toString("utf8");
  const valid = Buffer.from(text, "utf8").equals(stdout);
  const expected: Expected = {
    hash: known.hash,
    ...(valid ? { stdout: text.replace(SELINUX_MARK, "$1$2") } : { stdoutBase64: stdout.toString("base64") }),
    stderr,
    status: Number(status)
  };
  const group = answers.get(known.group) ?? new Map<string, Expected>();
  group.set(known.name, expected);
  answers.set(known.group, group);
}

fs.mkdirSync(EXPECTED_DIR, { recursive: true });
for (const group of groups) {
  const found = answers.get(group.name) ?? new Map<string, Expected>();
  const missing = group.cases.filter((entry) => !found.has(entry.name));
  if (missing.length > 0) throw new Error(`no answer for ${missing.map((entry) => entry.name).join(", ")}`);
  const file: ExpectedFile = {
    reference,
    cases: Object.fromEntries(group.cases.map((entry) => [entry.name, found.get(entry.name) as Expected]))
  };
  fs.writeFileSync(new URL(`${group.name}.json`, EXPECTED_DIR), `${JSON.stringify(file, null, 1)}\n`);
  console.log(`${group.name}: ${group.cases.length} answers (${reference})`);
}
