// Builds dist/node-lib.bin, the module id to source table runNode loads (src/lib-table.ts), from third_party/node.
// Usage: node packages/node-layer/scripts/build-lib.ts
import fs from "node:fs";
import path from "node:path";

import { encodeLibTable } from "../src/lib-table.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");
const nodeRoot = path.join(packageRoot, "third_party/node");
const outPath = path.join(packageRoot, "dist/node-lib.bin");

/** Dependencies js2c embeds under internal/deps (node.gyp `deps_files`) that this layer ships. */
const DEPS: Readonly<Record<string, string>> = {
  "internal/deps/acorn/acorn/dist/acorn": "deps/acorn/acorn/dist/acorn.js",
  "internal/deps/acorn/acorn-walk/dist/walk": "deps/acorn/acorn-walk/dist/walk.js",
  "internal/deps/minimatch/index": "deps/minimatch/index.js",
  "internal/deps/undici/undici": "deps/undici/undici.js"
};

function collect(dir: string, prefix: string, into: Record<string, string>): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full, `${prefix}${entry.name}/`, into);
    else if (entry.name.endsWith(".js")) into[`${prefix}${entry.name.slice(0, -3)}`] = fs.readFileSync(full, "utf8");
  }
}

const sources: Record<string, string> = {};
collect(path.join(nodeRoot, "lib"), "", sources);
for (const [id, rel] of Object.entries(DEPS)) sources[id] = fs.readFileSync(path.join(nodeRoot, rel), "utf8");

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, encodeLibTable(sources));
const bytes = fs.statSync(outPath).size;
console.log(
  `wrote ${path.relative(process.cwd(), outPath)}: ${Object.keys(sources).length} modules, ${(bytes / 1e6).toFixed(2)} MB`
);
