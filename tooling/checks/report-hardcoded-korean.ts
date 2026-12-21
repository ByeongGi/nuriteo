// Reports the web app's Korean UI strings that do not yet go through the i18n dictionaries
// (apps/web/src/i18n), per directory, so the English migration can be tracked. Report only: it
// always exits 0. A line counts when it has Hangul outside a comment; the dictionaries,
// stories and generated files (the help pages come from docs/user) are skipped. Every directory
// under apps/web/src is walked, so new screens show up without changing this script.
//
//   node tooling/checks/report-hardcoded-korean.ts            (table by directory)
//   node tooling/checks/report-hardcoded-korean.ts --files    (one row per file)
//   node tooling/checks/report-hardcoded-korean.ts --depth 4  (group by deeper directories)
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const sourceRoot = path.join(root, "apps/web/src");
const HANGUL = /[\u3131-\u318e\uac00-\ud7a3]/u;
const SKIPPED = [/^i18n\//u, /\.stories\.tsx?$/u, /\.generated\.ts$/u];

const args = process.argv.slice(2);
const byFile = args.includes("--files");
const depthIndex = args.indexOf("--depth");
const depth = depthIndex === -1 ? 3 : Number(args[depthIndex + 1]);

interface Row {
  files: number;
  lines: number;
}

const rows = new Map<string, Row>();
let totalLines = 0;
let totalFiles = 0;

for (const file of walk(sourceRoot)) {
  const relative = path.relative(sourceRoot, file).split(path.sep).join("/");
  if (SKIPPED.some((pattern) => pattern.test(relative))) continue;
  const lines = countKoreanLines(fs.readFileSync(file, "utf8"));
  if (lines === 0) continue;
  const key = byFile ? relative : groupKey(relative);
  const row = rows.get(key) ?? { files: 0, lines: 0 };
  row.files += 1;
  row.lines += lines;
  rows.set(key, row);
  totalLines += lines;
  totalFiles += 1;
}

const sorted = [...rows.entries()].sort((left, right) => right[1].lines - left[1].lines);
const width = Math.max(10, ...sorted.map(([key]) => key.length));
console.log(`Hard-coded Korean lines under apps/web/src (not via src/i18n):\n`);
console.log(`${"path".padEnd(width)}  ${"files".padStart(5)}  ${"lines".padStart(5)}`);
for (const [key, row] of sorted) {
  console.log(`${key.padEnd(width)}  ${String(row.files).padStart(5)}  ${String(row.lines).padStart(5)}`);
}
console.log(`\n${"total".padEnd(width)}  ${String(totalFiles).padStart(5)}  ${String(totalLines).padStart(5)}`);

function groupKey(relative: string): string {
  const parts = relative.split("/");
  return parts.slice(0, Math.min(depth, parts.length - 1)).join("/") || ".";
}

/** Counts lines with Hangul once line and block comments are removed. */
function countKoreanLines(source: string): number {
  let count = 0;
  let inBlock = false;
  for (const rawLine of source.split("\n")) {
    let line = rawLine;
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//gu, "");
    const blockStart = line.indexOf("/*");
    if (blockStart !== -1) {
      line = line.slice(0, blockStart);
      inBlock = true;
    }
    line = line.replace(/(^|[^:"'`])\/\/.*$/u, "$1");
    if (HANGUL.test(line)) count += 1;
  }
  return count;
}

function* walk(directory: string): Generator<string> {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(?:ts|tsx)$/u.test(entry.name)) yield full;
  }
}
