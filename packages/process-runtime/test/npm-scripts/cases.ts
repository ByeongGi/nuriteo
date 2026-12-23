/**
 * Writes the scripts the survey found runnable as a conformance case group in `DIR/cases/`, each
 * with `node` and `npx` replaced by functions that print their arguments, so the shell and the
 * utilities are what is compared:
 *
 *   node packages/process-runtime/test/npm-scripts/cases.ts runnable.json DIR
 *   CONFORMANCE_DIR=DIR node packages/process-runtime/test/conformance/generate.ts npm
 *   CONFORMANCE_DIR=DIR node packages/process-runtime/test/conformance/run.ts npm
 */
import fs from "node:fs";
import path from "node:path";

const [source, dir] = process.argv.slice(2);
if (source === undefined || dir === undefined) throw new Error("usage: cases.ts runnable.json DIR");
const runnable = JSON.parse(fs.readFileSync(source, "utf8")) as { id: string; name: string; script: string }[];
const STUBS = 'node() { echo "node $*"; }; npx() { echo "npx $*"; }; ';
const cases = runnable.map((entry, index) => ({
  name: `${index}-${`${entry.id}-${entry.name}`.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 60)}`,
  script: STUBS + entry.script
}));
fs.mkdirSync(path.join(dir, "cases"), { recursive: true });
fs.mkdirSync(path.join(dir, "expected"), { recursive: true });
const loader = path.relative(path.join(dir, "cases"), new URL("../conformance/cases.ts", import.meta.url).pathname);
fs.writeFileSync(
  path.join(dir, "cases", "npm.ts"),
  `import type { Case } from "${loader}";\n\nexport const CASES: readonly Case[] = ${JSON.stringify(cases, null, 1)};\n`
);
console.log(`${cases.length} cases in ${path.join(dir, "cases", "npm.ts")}`);
