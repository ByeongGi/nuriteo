/**
 * Harvests (mode, parent, specifier) triples from real node_modules trees: every static and
 * literal dynamic import and every literal require() in the packages' own files, plus probes
 * built from each package.json (exports keys, pattern expansions, imports keys, self
 * references, missing subpaths, directory imports, builtins).
 */
import fs from "node:fs";
import path from "node:path";

import { init, parse } from "../../vendor/es-module-lexer/lexer.js";

export type Pair = { readonly mode: "import" | "require"; readonly parent: string; readonly specifier: string };

const REQUIRE = /(?:^|[^.\w$])require\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;
const SOURCE = /\.(?:js|mjs|cjs)$/;
const MAX_FILE_BYTES = 2_000_000;

function walk(root: string, visit: (file: string) => void): void {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() ?? root;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) visit(full);
    }
  }
}

function objectKeys(value: unknown): string[] {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.keys(value) : [];
}

function firstFile(dir: string): string | undefined {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).find((entry) => entry.isFile() && SOURCE.test(entry.name))
      ?.name;
  } catch {
    return undefined;
  }
}

export async function harvest(roots: readonly string[]): Promise<Pair[]> {
  await init;
  const pairs = new Map<string, Pair>();
  const add = (pair: Pair) => pairs.set(`${pair.mode}\0${pair.parent}\0${pair.specifier}`, pair);
  for (const root of roots) {
    const realRoot = fs.realpathSync(root);
    const nodeModules = path.join(realRoot, "node_modules");
    const consumers = [path.join(realRoot, "consumer.mjs"), path.join(realRoot, "consumer.cjs")];
    walk(nodeModules, (file) => {
      if (path.basename(file) === "package.json") {
        probePackage(file, consumers, add);
        return;
      }
      if (!SOURCE.test(file) || fs.statSync(file).size > MAX_FILE_BYTES) return;
      const source = fs.readFileSync(file, "utf8");
      try {
        const [imports] = parse(source);
        for (const entry of imports) {
          if (entry.type === "import-meta" || entry.specifier === undefined || (entry.type === "dynamic" && entry.glob))
            continue;
          add({ mode: "import", parent: file, specifier: entry.specifier });
        }
      } catch {
        // Not ESM syntax the lexer accepts; its require() calls are still harvested below.
      }
      for (const match of source.matchAll(REQUIRE)) {
        const specifier = match[2];
        if (specifier !== undefined) add({ mode: "require", parent: file, specifier });
      }
    });
    for (const parent of consumers) {
      for (const specifier of [
        "fs",
        "node:fs",
        "fs/promises",
        "node:test",
        "test",
        "node:nope",
        "data:text/javascript,export default 1",
        "./missing.js",
        "./node_modules",
        ".",
        "..",
        "/",
        "#nope",
        "@scope",
        "%invalid",
        "nope-package"
      ]) {
        add({ mode: "import", parent, specifier });
        add({ mode: "require", parent, specifier });
      }
    }
  }
  return [...pairs.values()];
}

function probePackage(pjsonPath: string, consumers: readonly string[], add: (pair: Pair) => void): void {
  let config: unknown;
  try {
    config = JSON.parse(fs.readFileSync(pjsonPath, "utf8"));
  } catch {
    return;
  }
  if (typeof config !== "object" || config === null) return;
  const name: unknown = Reflect.get(config, "name");
  const dir = path.dirname(pjsonPath);
  const insideNodeModules = dir.split(path.sep).includes("node_modules");
  const exports: unknown = Reflect.get(config, "exports");
  const imports: unknown = Reflect.get(config, "imports");
  const sample = firstFile(dir);
  const insider = path.join(dir, sample ?? "index.js");
  const both = (parent: string, specifier: string) => {
    add({ mode: "import", parent, specifier });
    add({ mode: "require", parent, specifier });
  };
  if (typeof name === "string" && insideNodeModules) {
    const reachable = dir.endsWith(path.join("node_modules", name));
    if (reachable) {
      for (const parent of consumers) {
        both(parent, name);
        both(parent, `${name}/package.json`);
        both(parent, `${name}/__missing__`);
        both(parent, `${name}/a%2Fb`);
        for (const key of objectKeys(exports)) {
          if (!key.startsWith("./")) continue;
          if (!key.includes("*")) both(parent, name + key.slice(1));
          else {
            both(parent, name + key.slice(1).replace("*", "__probe__"));
            const prefix = key.slice(2, key.indexOf("*"));
            const real = firstFile(path.join(dir, prefix));
            if (real !== undefined) both(parent, `${name}/${prefix}${real.replace(/\.(?:m|c)?js$/, "")}`);
          }
        }
      }
    }
    both(insider, name);
    both(insider, `${name}/package.json`);
  }
  for (const key of objectKeys(imports)) both(insider, key.includes("*") ? key.replace("*", "__probe__") : key);
  for (const specifier of ["./__missing__.js", "./", ".", "../", "./package.json"]) both(insider, specifier);
  if (sample !== undefined) both(insider, `./${sample.replace(/\.(?:m|c)?js$/, "")}`);
}
