// Bundles each process worker entry into one file with no imports: a process worker runs guest
// code, so its CSP lets it load scripts only from the module service's paths, never the app's own
// (design 8.5). Usage: node packages/node-layer/scripts/build-worker.ts
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(packageRoot, "../..");

/** Rolldown as the repository's Vite pins it; it is not a direct dependency. */
const rolldownEntry = createRequire(
  createRequire(path.join(repoRoot, "package.json")).resolve("vite/package.json")
).resolve("rolldown");
const { rolldown } = (await import(pathToFileURL(rolldownEntry).href)) as typeof import("rolldown");

/** Entry to output, relative to the package; a test entry adds the test programs, the marked one spawn-phase marks. */
export const WORKER_BUNDLES = {
  "src/process-worker.ts": "dist/process-worker.js",
  "test/process-worker.ts": "dist/test-process-worker.js",
  "test/marked-process-worker.ts": "dist/marked-process-worker.js"
} as const;

/**
 * Every process and thread worker holds the bundle's source for as long as it lives (Blink keeps
 * it for V8 to compile functions lazily), so its size is paid once per worker: 1.6 MB as written,
 * 1.0 MB with local names shortened and whitespace and comments dropped. Function and class
 * names are kept, as is the code's shape: no compression, which rewrites expressions.
 */
const MINIFY = { compress: false, mangle: true, codegen: { removeWhitespace: true } } as const;

for (const [entry, output] of Object.entries(WORKER_BUNDLES)) {
  const bundle = await rolldown({
    input: path.join(packageRoot, entry),
    platform: "browser",
    // Reached only in a Node worker; a browser never evaluates these imports.
    external: [/^node:/],
    logLevel: "warn"
  });
  await bundle.write({
    file: path.join(packageRoot, output),
    format: "esm",
    codeSplitting: false,
    sourcemap: false,
    minify: MINIFY,
    keepNames: true
  });
  await bundle.close();
  const text = fs.readFileSync(path.join(packageRoot, output), "utf8");
  const imports = [...text.matchAll(/^\s*import\b[^(]*?from\s*["']([^"']+)["']/gm)].map((match) => match[1]);
  if (imports.length > 0) throw new Error(`${output} still imports ${imports.join(", ")}`);
  console.log(
    `wrote ${path.relative(process.cwd(), path.join(packageRoot, output))}: ${(text.length / 1e3).toFixed(0)} kB`
  );
}
