// Fails if a tracked file names a path on the machine that wrote it: a home directory (/Users/…,
// /home/<someone>/…) or a temp directory that was used as a default (/private/tmp, /var/folders,
// a Claude session's /tmp/claude-…). Tests fetch their inputs with `pnpm fetch:test-inputs` and
// write under the OS temp dir they ask for; a path like these in the tree is a default that only
// worked on one machine. Text files are read whole; the committed binaries that must build the
// same anywhere are scanned for such strings, as `strings` would show them.
//
//   node tooling/checks/check-host-paths.ts     (run by `pnpm check:workspace`)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");

/**
 * Homes that are not a person's machine: the guest's own user in the virtual kernel and the
 * shipped runtimes (`user`), Emscripten's default home in wasm-git (`web_user`), the guest home
 * the WebContainer-style compatibility tests use (`webcontainer`), and the GitHub Actions runner
 * that CI and `pnpm ci:local` reproduce (`runner`).
 */
const GUEST_HOMES = ["user", "web_user", "webcontainer", "runner"];

const HOST_PATH = new RegExp(
  [
    String.raw`/Users/[^\s"'\x60/]`,
    String.raw`/home/(?!(?:${GUEST_HOMES.join("|")})/)[\w.-]+/`,
    String.raw`/private/(?:tmp|var)/`,
    String.raw`/var/folders/`,
    String.raw`/tmp/claude`,
    String.raw`claude-\d{3}\b`
  ].join("|"),
  "gu"
);
/** In a binary every home counts: a guest's home has no business in a compiled module either. */
const BINARY_HOST_PATH = new RegExp(`${HOST_PATH.source}|/home/[\\w.-]+/`, "gu");

/**
 * Committed binaries that are built reproducibly (an earlier system_wasm.wasm carried 93 host
 * paths from the machine that built it).
 */
const REPRODUCIBLE_BINARIES = [
  "packages/workspace-runtime/assets/runtime/system_wasm.wasm",
  "packages/node-layer/native/node-native.wasm"
];

/** Tracked paths (a file, or a directory ending in `/`) whose host paths are expected, and why. */
const ALLOWED: readonly (readonly [prefix: string, reason: string])[] = [
  ["tooling/checks/check-host-paths.ts", "this check, which spells out the patterns it looks for"],
  [
    "crates/nuriteo-server/",
    "the self-hosted server's tests use host paths of their own; that crate is outside this check's scope"
  ],
  [
    "compat/ecosystem-fixture-actual-product-results.json",
    "recorded compatibility results: the paths the runs printed, kept as evidence"
  ],
  [
    "compat/ecosystem-fixture-results.json",
    "recorded compatibility results: the paths the runs printed, kept as evidence"
  ],
  [
    "packages/node-layer/third_party/",
    "Node's own vendored tests, whose path and URL cases use home directories as data"
  ],
  [
    "packages/workspace-runtime/assets/vendor/",
    "vendored bundles (Next, rspack, webpack, Vite's rolldown binding) with their authors' source paths and examples in comments and strings"
  ],
  [
    "tests/fixtures/package-managers/cli/npm/10.9.2/installed.json",
    "fixture provenance: the tarball path the vendored npm was unpacked from"
  ],
  [
    "tests/fixtures/package-managers/cli/pnpm/9.15.9/installed.json",
    "fixture provenance: the tarball path the vendored pnpm was unpacked from"
  ],
  [
    "tests/fixtures/package-managers/cli/yarn/1.22.22/installed.json",
    "fixture provenance: the tarball path the vendored yarn was unpacked from"
  ],
  [
    "tests/fixtures/package-managers/cli/npm/10.9.2/package/",
    "the vendored npm package as published: docs and node-gyp tests with example home paths"
  ],
  [
    "tests/fixtures/package-managers/cli/pnpm/9.15.9/package/",
    "the vendored pnpm package as published: node-gyp tests with example home paths"
  ],
  [
    "release/ga/artifacts/CHART-SHA256SUMS",
    "a recorded release artifact: release/ga/package-chart.sh writes the chart's absolute path into it"
  ]
];

const allowedPrefix = (file: string): string | undefined =>
  ALLOWED.find(([prefix]) => (prefix.endsWith("/") ? file.startsWith(prefix) : file === prefix))?.[0];

const findings: string[] = [];

// Text files git can tell are text; a broad pattern picks candidates, then the exact one reads them.
const candidates = execFileSync(
  "git",
  [
    "grep",
    "-I",
    "-l",
    "-z",
    "-E",
    "/Users/|/home/[^/]+/|/private/(tmp|var)/|/var/folders/|/tmp/claude|claude-[0-9]{3}",
    "--",
    "."
  ],
  { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
)
  .split("\0")
  .filter(Boolean);
const used = new Set<string>();
for (const file of candidates) {
  const allowed = allowedPrefix(file);
  if (allowed !== undefined) {
    used.add(allowed);
    continue;
  }
  const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n");
  lines.forEach((line, index) => {
    for (const match of line.matchAll(HOST_PATH))
      findings.push(
        `${file}:${index + 1}: ${JSON.stringify(line.slice(Math.max(0, match.index - 30), match.index + 60).trim())}`
      );
  });
}

for (const file of REPRODUCIBLE_BINARIES) {
  const absolute = path.join(root, file);
  if (!fs.existsSync(absolute)) {
    findings.push(`${file}: missing (this check scans it for host paths; update REPRODUCIBLE_BINARIES if it moved)`);
    continue;
  }
  // Printable runs of four or more bytes, as `strings` shows them.
  const text = fs.readFileSync(absolute).toString("latin1");
  for (const run of text.matchAll(/[\x20-\x7e]{4,}/gu)) {
    for (const match of run[0].matchAll(BINARY_HOST_PATH))
      findings.push(
        `${file} (byte ${run.index + match.index}): ${JSON.stringify(run[0].slice(Math.max(0, match.index - 30), match.index + 60))}`
      );
  }
}

// An allowlist entry nothing needs any more is removed, so the list stays the list of real exceptions.
const stale = ALLOWED.filter(([prefix]) => prefix !== "tooling/checks/check-host-paths.ts" && !used.has(prefix)).map(
  ([prefix]) => prefix
);

if (findings.length > 0 || stale.length > 0) {
  if (findings.length > 0)
    console.error(
      `host paths in tracked files (a machine's home or temp directory used as a default; use the OS temp dir, a pinned input from \`pnpm fetch:test-inputs\`, or process.execPath instead):\n  ${findings.join("\n  ")}`
    );
  if (stale.length > 0)
    console.error(
      `allowlist entries in tooling/checks/check-host-paths.ts that no file needs any more; remove them:\n  ${stale.join("\n  ")}`
    );
  process.exit(1);
}
console.log(
  `no host paths: ${candidates.length} candidate text files checked (${used.size} allowlisted paths, reasons in tooling/checks/check-host-paths.ts), ${REPRODUCIBLE_BINARIES.length} reproducible binaries scanned`
);
