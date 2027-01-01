// Packs the npm CLI of Node v26.15.1's distribution into dist/npm-image.bin for src/npm-image.ts.
// The tree is read from a Node v26.15.1 install (default: the one running this script) and must
// match NPM_RELEASE's digest, so every image holds the same bytes. Nothing in npm is changed; the
// image adds npm's builtin config file and the npm and npx links.
// Usage: node packages/node-layer/scripts/build-npm-image.ts [--from <npm dir>] [--print-digest]
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { NPM_BUILTIN_CONFIG, NPM_LINKS, NPM_RELEASE, NPM_ROOT } from "../src/npm-image.ts";
import type { ImageEntry } from "../src/npm-image.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const from = args.includes("--from")
  ? (args[args.indexOf("--from") + 1] ?? "")
  : path.resolve(path.dirname(process.execPath), "../lib/node_modules/npm");
const output = path.join(packageRoot, "dist/npm-image.bin");

/**
 * The files of the distribution that can be executed; the others are 0644 and directories 0755.
 * The modes an install has are not read: GitHub's runner images open all of theirs to everyone
 * (0777). The digest covers the modes, so a name wrong or missing here does not pass it.
 */
const EXECUTABLE: ReadonlySet<string> = new Set([
  "bin/node-gyp-bin/node-gyp",
  "bin/node-gyp-bin/node-gyp.cmd",
  "bin/npm",
  "bin/npm-cli.js",
  "bin/npm-prefix.js",
  "bin/npm.cmd",
  "bin/npx",
  "bin/npx-cli.js",
  "bin/npx.cmd",
  "lib/utils/completion.sh",
  "node_modules/@npmcli/arborist/bin/index.js",
  "node_modules/@npmcli/installed-package-contents/bin/index.js",
  "node_modules/@npmcli/run-script/lib/node-gyp-bin/node-gyp",
  "node_modules/@npmcli/run-script/lib/node-gyp-bin/node-gyp.cmd",
  "node_modules/cssesc/bin/cssesc",
  "node_modules/node-gyp/bin/node-gyp.js",
  "node_modules/node-gyp/gyp/gyp",
  "node_modules/node-gyp/gyp/gyp.bat",
  "node_modules/node-gyp/gyp/gyp_main.py",
  "node_modules/node-gyp/gyp/pylib/gyp/MSVSSettings_test.py",
  "node_modules/node-gyp/gyp/pylib/gyp/__init__.py",
  "node_modules/node-gyp/gyp/pylib/gyp/common_test.py",
  "node_modules/node-gyp/gyp/pylib/gyp/easy_xml_test.py",
  "node_modules/node-gyp/gyp/pylib/gyp/flock_tool.py",
  "node_modules/node-gyp/gyp/pylib/gyp/generator/msvs_test.py",
  "node_modules/node-gyp/gyp/pylib/gyp/input_test.py",
  "node_modules/node-gyp/gyp/pylib/gyp/mac_tool.py",
  "node_modules/node-gyp/gyp/pylib/gyp/win_tool.py",
  "node_modules/node-gyp/gyp/test_gyp.py",
  "node_modules/nopt/bin/nopt.js",
  "node_modules/pacote/bin/index.js",
  "node_modules/qrcode-terminal/bin/qrcode-terminal.js",
  "node_modules/semver/bin/semver.js",
  "node_modules/which/bin/which.js"
]);

type Walked = { readonly relative: string; readonly kind: "dir" | "file"; readonly mode: number };

function walk(relative = ""): Walked[] {
  return (
    fs
      .readdirSync(path.join(from, relative), { withFileTypes: true })
      // Python writes __pycache__ beside node-gyp's gyp sources when it runs them; the distribution has none.
      .filter((entry) => !(entry.isDirectory() && entry.name === "__pycache__"))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .flatMap((entry): Walked[] => {
        const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (entry.isSymbolicLink()) throw new Error(`${child} is a symlink; npm's tree has none`);
        return entry.isDirectory()
          ? [{ relative: child, kind: "dir", mode: 0o755 }, ...walk(child)]
          : [{ relative: child, kind: "file", mode: EXECUTABLE.has(child) ? 0o755 : 0o644 }];
      })
  );
}

const version: unknown = JSON.parse(fs.readFileSync(path.join(from, "package.json"), "utf8")).version;
if (version !== NPM_RELEASE.version)
  throw new Error(`${from} holds npm ${String(version)}, not ${NPM_RELEASE.version}`);

const tree = walk();
const digest = crypto.createHash("sha256");
for (const item of tree) {
  digest.update(`${item.kind} ${item.relative} ${item.mode.toString(8)}\n`);
  if (item.kind === "file") digest.update(fs.readFileSync(path.join(from, item.relative)));
}
const treeSha256 = digest.digest("hex");
if (args.includes("--print-digest")) {
  console.log(treeSha256);
  process.exit(0);
}
if (treeSha256 !== NPM_RELEASE.treeSha256)
  throw new Error(`npm tree at ${from} has digest ${treeSha256}, not ${NPM_RELEASE.treeSha256}`);

const entries: ImageEntry[] = [];
const chunks: Buffer[] = [];
for (const item of tree) {
  const guest = `${NPM_ROOT}/${item.relative}`;
  if (item.kind === "dir") {
    entries.push({ kind: "dir", path: guest });
    continue;
  }
  const bytes = fs.readFileSync(path.join(from, item.relative));
  entries.push({ kind: "file", path: guest, mode: item.mode, size: bytes.byteLength });
  chunks.push(bytes);
}
const config = Buffer.from(NPM_BUILTIN_CONFIG);
entries.push({ kind: "file", path: `${NPM_ROOT}/npmrc`, mode: 0o644, size: config.byteLength });
chunks.push(config);
for (const link of NPM_LINKS) entries.push({ kind: "link", ...link });

const manifest = Buffer.from(JSON.stringify(entries));
const length = Buffer.alloc(4);
length.writeUInt32LE(manifest.byteLength);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, Buffer.concat([length, manifest, ...chunks]));
console.log(
  `wrote ${path.relative(process.cwd(), output)}: npm ${NPM_RELEASE.version}, ${tree.filter((item) => item.kind === "file").length} files, tree sha256 ${treeSha256}`
);
