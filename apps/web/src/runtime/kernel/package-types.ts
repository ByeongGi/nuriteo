/**
 * Declaration files for the editor, taken from the kernel's node_modules: the ones TypeScript
 * reaches when it resolves the project's dependencies, through package.json `exports` (conditions
 * `types`, `import`, `default`) where a package has them and node10 rules otherwise. Monaco's
 * language service resolves with node10, which ignores `exports`, so an entry only `exports` names
 * comes with a generated package.json whose `types` points at it, where node10 looks. Paths are
 * relative to the project root, so the editor can place them where its own resolution looks:
 * `node_modules/<package>/...`.
 */
import { packageNamesFromManifest, typePackagesFromManifest } from "#src/projects/_utils/project-typescript-options.ts";

/** What acquisition found: file texts by project-relative path, and the dependencies that resolved to them. */
export type PackageTypes = {
  /** Declarations and the package.json files resolution reads, e.g. `node_modules/@types/react/index.d.ts`. */
  readonly files: ReadonlyMap<string, string>;
  /** Dependencies whose bare import resolves to declarations; the rest stay untyped. */
  readonly typed: ReadonlySet<string>;
};

/** Reads project-relative paths in one go; null for a path that is not a readable file. */
export type ReadFiles = (paths: readonly string[]) => Promise<ReadonlyArray<string | null>>;

/** Text length counts UTF-16 code units, as the editor holds the text. */
export type PackageTypesLimits = { readonly maxFiles: number; readonly maxLength: number };

/**
 * A project whose declarations exceed these keeps what it read first. The Next starter takes 544
 * files and 5.3 M code units; the language service parses every one of them on the first check.
 */
export const PACKAGE_TYPES_LIMITS: PackageTypesLimits = { maxFiles: 2000, maxLength: 16 * 1024 * 1024 };

const DECLARATION = /\.d\.(?:ts|mts|cts)$/u;
const SPECIFIERS = [
  /\bfrom\s*["']([^"'\n]+)["']/gu,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/gu,
  /\bimport\s*["']([^"'\n]+)["']/gu,
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/gu,
  /\bdeclare\s+module\s*["']([^"'\n]+)["']/gu
];
const REFERENCE_PATH = /^\s*\/\/\/\s*<reference\s+path\s*=\s*["']([^"']+)["']/gmu;
const REFERENCE_TYPES = /^\s*\/\/\/\s*<reference\s+types\s*=\s*["']([^"']+)["']/gmu;

/** Next writes the type references a project's own routers need here, e.g. next/navigation-types/compat/navigation. */
const NEXT_ENV = "next-env.d.ts";

/**
 * Whether a declaration file changes the types of `name`'s own modules: `declare module "name/x"`
 * in a file that is itself a module. In an ambient file, such as vite/client, it declares a new one.
 * The editor applies every file it is given, so one nothing asked for would change them for code
 * that never opted in: Next's navigation-types/compat makes `usePathname()` nullable for pages/.
 */
function augmentsOwnModule(text: string, name: string): boolean {
  if (!/^(?:import|export)\b/mu.test(text)) return false;
  return [...text.matchAll(/^\s*declare\s+module\s*["']([^"'\n]+)["']/gmu)].some(
    (match) => match[1] === name || match[1]?.startsWith(`${name}/`) === true
  );
}

/** A reference from one declaration file to a module or a type package. */
type Reference = { readonly kind: "module" | "types"; readonly specifier: string };

/** A file the editor needs at `path` that node_modules does not hold there. */
type Generated = { readonly path: string; readonly text: string };

/**
 * A resolved declaration file, with the package.json node10 reads on the way to it: the package's
 * own, or one generated because only `exports` leads there.
 */
type Resolved =
  | { readonly kind: "node10"; readonly file: string; readonly manifest: string | null }
  | { readonly kind: "exports"; readonly file: string; readonly redirect: Generated };

const EXPORT_CONDITIONS = new Set(["types", "import", "default"]);

/** The importer the project's own imports resolve from. */
const PROJECT_ROOT_FILE = "package.json";

function declarationReferences(text: string): Reference[] {
  const references: Reference[] = [];
  for (const pattern of SPECIFIERS)
    for (const match of text.matchAll(pattern))
      if (match[1] !== undefined) references.push({ kind: "module", specifier: match[1] });
  for (const match of text.matchAll(REFERENCE_PATH))
    if (match[1] !== undefined)
      references.push({ kind: "module", specifier: match[1].startsWith(".") ? match[1] : `./${match[1]}` });
  for (const match of text.matchAll(REFERENCE_TYPES))
    if (match[1] !== undefined) references.push({ kind: "types", specifier: match[1] });
  return references;
}

/** Memoized reads, gathered into one ReadFiles call per turn of the event loop. */
function batchedReader(readFiles: ReadFiles): (path: string) => Promise<string | null> {
  const cache = new Map<string, Promise<string | null>>();
  let batch: { readonly path: string; readonly settle: PromiseWithResolvers<string | null> }[] = [];
  const flush = (): void => {
    const taken = batch;
    batch = [];
    readFiles(taken.map((entry) => entry.path)).then(
      (texts) => taken.forEach((entry, index) => entry.settle.resolve(texts[index] ?? null)),
      () => taken.forEach((entry) => entry.settle.resolve(null))
    );
  };
  return (path) => {
    const cached = cache.get(path);
    if (cached !== undefined) return cached;
    const settle = Promise.withResolvers<string | null>();
    if (batch.length === 0) setTimeout(flush, 0);
    batch.push({ path, settle });
    cache.set(path, settle.promise);
    return settle.promise;
  };
}

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function join(base: string, relative: string): string | null {
  const segments = base === "" ? [] : base.split("/");
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else segments.push(segment);
  }
  return segments.join("/");
}

/** `@scope/name/sub` → [`@scope/name`, `sub`]. */
function splitPackage(specifier: string): readonly [string, string] {
  const parts = specifier.split("/");
  const length = specifier.startsWith("@") ? 2 : 1;
  return [parts.slice(0, length).join("/"), parts.slice(length).join("/")];
}

/** Where `@types` keeps a package: `@scope/name` → `scope__name`. */
function typesName(name: string): string {
  return name.startsWith("@") ? name.slice(1).replace("/", "__") : name;
}

/** The node_modules directories node10 resolution searches from `file`, nearest first. */
function nodeModulesFrom(file: string): string[] {
  const directories: string[] = [];
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    if (!directory.endsWith("node_modules"))
      directories.push(directory === "" ? "node_modules" : `${directory}/node_modules`);
    if (directory === "") return directories;
  }
}

/** `to` relative to directory `from`, both project-relative: `./dist/index.d.ts`, `../types/x.d.ts`. */
function relative(from: string, to: string): string {
  const base = from.split("/");
  const target = to.split("/");
  let shared = 0;
  while (shared < base.length && shared < target.length - 1 && base[shared] === target[shared]) shared += 1;
  const up = base.length - shared;
  return `${up === 0 ? "./" : "../".repeat(up)}${target.slice(shared).join("/")}`;
}

/**
 * The `exports` value for `subpath` ("" for the package itself) and what a `*` in its key matched.
 * A pattern key with the longest prefix before its `*` wins, as in Node.
 */
function exportsEntry(exports: unknown, subpath: string): { readonly target: unknown; readonly star: string } | null {
  if (exports === undefined) return null;
  const isSubpathMap =
    typeof exports === "object" &&
    exports !== null &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((key) => key.startsWith("."));
  const entries: [string, unknown][] = isSubpathMap ? Object.entries(exports) : [[".", exports]];
  const wanted = subpath === "" ? "." : `./${subpath}`;
  let best: { readonly prefix: number; readonly target: unknown; readonly star: string } | null = null;
  for (const [key, target] of entries) {
    if (key === wanted) return { target, star: "" };
    const star = key.indexOf("*");
    if (star === -1 || key.includes("*", star + 1)) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (wanted.length < key.length || !wanted.startsWith(prefix) || !wanted.endsWith(suffix)) continue;
    if (best === null || prefix.length > best.prefix)
      best = { prefix: prefix.length, target, star: wanted.slice(prefix.length, wanted.length - suffix.length) };
  }
  return best;
}

/** The package-relative paths an `exports` value offers under EXPORT_CONDITIONS, in the order to try them; none for `null`. */
function exportTargets(target: unknown, star: string): string[] {
  if (typeof target === "string") return target.startsWith("./") ? [target.replaceAll("*", star)] : [];
  if (Array.isArray(target)) return target.flatMap((item: unknown) => exportTargets(item, star));
  if (typeof target !== "object" || target === null) return [];
  return Object.entries(target).flatMap(([condition, value]: [string, unknown]) =>
    EXPORT_CONDITIONS.has(condition) ? exportTargets(value, star) : []
  );
}

function stringField(manifest: unknown, key: string): string | undefined {
  if (typeof manifest !== "object" || manifest === null) return undefined;
  const value: unknown = Reflect.get(manifest, key);
  return typeof value === "string" && value !== "" ? value : undefined;
}

function parseManifest(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch {
    return undefined;
  }
}

/**
 * The subpaths a package offers besides its entry, which node10 resolves as files or folders under
 * it: `exports` keys (`./client`, `./jsx-runtime`) and the declarations `files` names
 * (`link.d.ts`, `types/global.d.ts`). Patterns are left out.
 */
function publicSubpaths(manifest: unknown): string[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const subpaths: string[] = [];
  const exports: unknown = Reflect.get(manifest, "exports");
  if (typeof exports === "object" && exports !== null && !Array.isArray(exports)) {
    for (const key of Object.keys(exports))
      if (key.startsWith("./") && key.length > 2 && !key.includes("*") && key !== "./package.json")
        subpaths.push(key.slice(2));
  }
  const files: unknown = Reflect.get(manifest, "files");
  if (Array.isArray(files)) {
    for (const file of files)
      if (typeof file === "string" && DECLARATION.test(file) && !file.includes("*"))
        subpaths.push(file.replace(/^\.\//u, "").replace(DECLARATION, ""));
  }
  return subpaths;
}

/** Resolves module specifiers to declaration files over a batched reader, as node10 resolution would. */
class Resolver {
  readonly #read: (path: string) => Promise<string | null>;

  constructor(read: (path: string) => Promise<string | null>) {
    this.#read = read;
  }

  /** The first candidate that exists; every candidate is read at once, so a miss costs no extra round. */
  async #first(candidates: readonly string[]): Promise<string | null> {
    const texts = await Promise.all(candidates.map((path) => this.#read(path)));
    const index = texts.findIndex((text) => text !== null);
    return index === -1 ? null : (candidates[index] ?? null);
  }

  /** `base` as a declaration file: itself if it is one, else with a declaration extension. */
  #asFile(base: string): string[] {
    if (DECLARATION.test(base)) return [base];
    const stem = base.replace(/\.(?:[cm]?js|jsx)$/u, "");
    if (stem !== base) return [`${stem}.d.ts`, `${stem}.d.mts`, `${stem}.d.cts`];
    return [`${base}.d.ts`];
  }

  /** `directory` as a package or a folder: its package.json `types`/`typings`/`main`, then index.d.ts. */
  async #asDirectory(directory: string): Promise<Resolved | null> {
    const manifestPath = `${directory}/package.json`;
    const manifest = parseManifest(await this.#read(manifestPath));
    const declared = stringField(manifest, "types") ?? stringField(manifest, "typings");
    const main = stringField(manifest, "main");
    const candidates: string[] = [];
    for (const entry of [declared, main]) {
      if (entry === undefined) continue;
      const base = join(directory, entry);
      if (base !== null) candidates.push(...this.#asFile(base), `${base}/index.d.ts`);
    }
    candidates.push(`${directory}/index.d.ts`);
    const file = await this.#first(candidates);
    if (file === null) return null;
    return { kind: "node10", file, manifest: manifest === undefined ? null : manifestPath };
  }

  /** A file or folder path: the file itself first, then the folder. */
  async #asPath(base: string): Promise<Resolved | null> {
    const [file, directory] = await Promise.all([this.#first(this.#asFile(base)), this.#asDirectory(base)]);
    if (file !== null) return { kind: "node10", file, manifest: null };
    return directory;
  }

  /**
   * `subpath` of the package at `root`: where its `exports` lead, if they lead to declarations,
   * else where node10 lands. When node10 alone would land elsewhere, a package.json at the path
   * node10 tries as a folder sends it to the `exports` file.
   */
  async #inPackage(root: string, subpath: string): Promise<Resolved | null> {
    const path = subpath === "" ? root : `${root}/${subpath}`;
    const [manifest, node10] = await Promise.all([
      this.#read(`${root}/package.json`).then(parseManifest),
      this.#asPath(path)
    ]);
    const exports = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "exports") : undefined;
    const entry = exportsEntry(exports, subpath);
    const candidates = (entry === null ? [] : exportTargets(entry.target, entry.star)).flatMap((target) => {
      const base = join(root, target);
      return base === null || !base.startsWith(`${root}/`) ? [] : this.#asFile(base);
    });
    const file = await this.#first(candidates);
    if (file === null || file === node10?.file) return node10;
    const types = relative(path, file);
    const text = JSON.stringify(
      subpath === ""
        ? { name: stringField(manifest, "name"), version: stringField(manifest, "version"), types }
        : { types }
    );
    return { kind: "exports", file, redirect: { path: `${path}/package.json`, text } };
  }

  /** Resolves `specifier` imported from `importer`; the package.json resolution read comes along. */
  async resolve(importer: string, reference: Reference): Promise<Resolved | null> {
    const { specifier } = reference;
    if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
      const base = join(dirname(importer), specifier);
      return base === null ? null : this.#asPath(base);
    }
    if (specifier.startsWith("/") || specifier.includes(":") || specifier.includes("*")) return null;
    const [name, subpath] = splitPackage(specifier);
    const order: string[] = [];
    for (const modules of nodeModulesFrom(importer)) {
      const own = `${modules}/${name}`;
      const types = `${modules}/@types/${typesName(name)}`;
      // A type reference looks in @types first; a module import in the package itself first.
      order.push(...(reference.kind === "types" ? [types, own] : [own, types]));
    }
    const results = await Promise.all(order.map((root) => this.#inPackage(root, subpath)));
    return results.find((result) => result !== null) ?? null;
  }
}

/**
 * The declarations the project's dependencies (package.json `dependencies`, `devDependencies`,
 * `optionalDependencies`, `peerDependencies`) reach: each package's entry, the subpaths it or its
 * @types package offers (`next/link`, `react-dom/client`, `react/jsx-runtime`), and everything
 * those import or reference, transitively. A file nothing reaches stays out, however many a
 * package ships.
 */
export async function acquirePackageTypes(
  manifestText: string | undefined,
  readFiles: ReadFiles,
  limits: PackageTypesLimits = PACKAGE_TYPES_LIMITS
): Promise<PackageTypes> {
  const read = batchedReader(readFiles);
  const resolver = new Resolver(read);
  const files = new Map<string, string>();
  const typed = new Set<string>();
  const visited = new Set<string>();
  let length = 0;

  const keep = async (path: string): Promise<string | null> => {
    if (files.has(path)) return null;
    const text = await read(path);
    if (text === null || files.has(path) || files.size >= limits.maxFiles || length + text.length > limits.maxLength)
      return null;
    files.set(path, text);
    length += text.length;
    return text;
  };

  const visit = async (path: string): Promise<void> => {
    if (visited.has(path)) return;
    visited.add(path);
    const text = await keep(path);
    if (text === null) return;
    await Promise.all(declarationReferences(text).map((reference) => follow(path, reference)));
  };

  /** A generated file replaces what node_modules holds at its path, which node10 would read instead. */
  const put = ({ path, text }: Generated): void => {
    const previous = files.get(path);
    const grown = text.length - (previous?.length ?? 0);
    if ((previous === undefined && files.size >= limits.maxFiles) || length + grown > limits.maxLength) return;
    files.set(path, text);
    length += grown;
  };

  const include = async (resolved: Resolved | null): Promise<void> => {
    if (resolved === null) return;
    switch (resolved.kind) {
      case "node10":
        if (resolved.manifest !== null) await keep(resolved.manifest);
        break;
      case "exports":
        put(resolved.redirect);
        break;
      default: {
        const _exhaustive: never = resolved;
        return _exhaustive;
      }
    }
    await visit(resolved.file);
  };

  const follow = async (importer: string, reference: Reference): Promise<void> =>
    include(await resolver.resolve(importer, reference));

  await Promise.all(
    packageNamesFromManifest(manifestText).map(async (name) => {
      const entry = await resolver.resolve(PROJECT_ROOT_FILE, { kind: "module", specifier: name });
      // A package whose entry has no declarations may still offer typed subpaths, as `react` does through @types.
      if (entry !== null) typed.add(name);
      const manifests = await Promise.all(
        [`node_modules/${name}/package.json`, `node_modules/@types/${typesName(name)}/package.json`].map(read)
      );
      const subpaths = new Set(manifests.flatMap((text) => publicSubpaths(parseManifest(text))));
      await Promise.all([
        include(entry),
        ...[...subpaths].map(async (subpath) => {
          const resolved = await resolver.resolve(PROJECT_ROOT_FILE, {
            kind: "module",
            specifier: `${name}/${subpath}`
          });
          if (resolved !== null && !augmentsOwnModule((await read(resolved.file)) ?? "", name)) await include(resolved);
        })
      ]);
    })
  );
  // @types/node and the like bring globals and modules (`process`, `node:fs`) nothing has to reference.
  await Promise.all(
    typePackagesFromManifest(manifestText).map((name) => follow(PROJECT_ROOT_FILE, { kind: "module", specifier: name }))
  );
  const nextEnv = await read(NEXT_ENV);
  if (nextEnv !== null)
    await Promise.all(
      declarationReferences(nextEnv)
        .filter((reference) => reference.kind === "types")
        .map((reference) => follow(NEXT_ENV, reference))
    );
  return { files, typed };
}
