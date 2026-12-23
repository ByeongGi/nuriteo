/**
 * Native packages the browser kernel replaces with their wasm builds at resolution time
 * (design section 8.6, experiment P6). Data only; `parseSubstitutionTable` validates it and
 * any table an environment supplies instead.
 */
export const DEFAULT_SUBSTITUTIONS: unknown = [
  {
    package: "lightningcss",
    versions: "*",
    replacement: { package: "lightningcss-wasm", versions: "*" },
    env: {},
    reason:
      "lightningcss ships only native .node bindings and has no wasm fallback; Vite 8 uses it to minify CSS, so vite build fails without it. lightningcss-wasm produced byte-identical output in experiment P6."
  },
  {
    package: "esbuild",
    versions: "*",
    replacement: { package: "esbuild-wasm", versions: "=" },
    env: {},
    reason:
      "esbuild's install script fails on wasm32, which fails the whole npm install (Vite 5 to 7, tsx). esbuild-wasm has the same JavaScript API. The alternative is ESBUILD_BINARY_PATH pointing at esbuild-wasm/bin/esbuild of exactly the same version; a different version fails esbuild's version check."
  },
  {
    package: "rollup",
    versions: ">=4",
    replacement: { package: "@rollup/wasm-node", versions: "=" },
    env: {},
    reason:
      "rollup 4 loads a platform package (@rollup/rollup-<platform>) and has no wasm32 entry, so it cannot find its native binding. @rollup/wasm-node is the same release built for wasm."
  },
  {
    package: "@swc/core",
    versions: "*",
    replacement: { package: "@swc/wasm", versions: "*" },
    env: {},
    reason:
      "@swc/core loads its native binding before trying wasm and fails. @swc/wasm exposes transform, transformSync, parse, parseSync, print, printSync, minify and minifySync, but not the plugin or bundling APIs."
  }
];

export type Substitution = {
  readonly package: string;
  /** npm range the original package's installed version must satisfy for the entry to apply. */
  readonly versions: string;
  /**
   * The replacement package and the npm range it must satisfy; `=` means the original's exact
   * version. `from` is a node_modules directory the environment provides it in (for example a
   * preinstalled read-only tree); without it, the replacement is looked up from the importer
   * like any dependency.
   */
  readonly replacement: { readonly package: string; readonly versions: string; readonly from?: string };
  readonly env: Readonly<Record<string, string>>;
  readonly reason: string;
};

export type SubstitutionTable = ReadonlyMap<string, Substitution>;

export class SubstitutionTableError extends Error {}

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new SubstitutionTableError(`${where} must be an object`);
  return Object.fromEntries(Object.entries(value));
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value === "")
    throw new SubstitutionTableError(`${where} must be a non-empty string`);
  return value;
}

export function parseSubstitutionTable(input: unknown, isRange: (range: string) => boolean): SubstitutionTable {
  if (!Array.isArray(input)) throw new SubstitutionTableError("the substitution table must be an array");
  const table = new Map<string, Substitution>();
  input.forEach((raw: unknown, index) => {
    const where = `substitution ${index}`;
    const entry = record(raw, where);
    const replacement = record(entry["replacement"], `${where}.replacement`);
    const env = record(entry["env"], `${where}.env`);
    const parsed: Substitution = {
      package: text(entry["package"], `${where}.package`),
      versions: text(entry["versions"], `${where}.versions`),
      replacement: {
        package: text(replacement["package"], `${where}.replacement.package`),
        versions: text(replacement["versions"], `${where}.replacement.versions`),
        ...(replacement["from"] === undefined ? {} : { from: text(replacement["from"], `${where}.replacement.from`) })
      },
      env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, text(value, `${where}.env.${key}`)])),
      reason: text(entry["reason"], `${where}.reason`)
    };
    if (!isRange(parsed.versions))
      throw new SubstitutionTableError(`${where}.versions "${parsed.versions}" is not a supported range`);
    if (parsed.replacement.versions !== "=" && !isRange(parsed.replacement.versions)) {
      throw new SubstitutionTableError(
        `${where}.replacement.versions "${parsed.replacement.versions}" is not a supported range`
      );
    }
    if (parsed.replacement.from !== undefined && !/^\/.*\/node_modules$/.test(parsed.replacement.from)) {
      throw new SubstitutionTableError(
        `${where}.replacement.from must be an absolute path to a node_modules directory`
      );
    }
    if (table.has(parsed.package)) throw new SubstitutionTableError(`${where} repeats ${parsed.package}`);
    table.set(parsed.package, parsed);
  });
  return table;
}

/** Variables a process should start with so substituted packages pick their wasm paths. */
export function substitutionEnvironment(table: SubstitutionTable): Readonly<Record<string, string>> {
  return Object.assign({}, ...[...table.values()].map((entry) => entry.env));
}
