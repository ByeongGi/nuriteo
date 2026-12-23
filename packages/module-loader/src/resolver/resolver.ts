import { NODE_BUILTINS } from "../builtins/generated.ts";
import { runAsync, runSync, stat } from "../fs.ts";
import type { AsyncFs, Effect, EntryKind, FsCounter, SyncFs } from "../fs.ts";
import { dirname, fileUrlToPath, pathToFileUrl } from "../paths.ts";
import { parseRange, satisfies } from "../substitution/semver.ts";
import { DEFAULT_SUBSTITUTIONS, parseSubstitutionTable } from "../substitution/table.ts";
import type { Substitution, SubstitutionTable } from "../substitution/table.ts";
import { nodeModulePaths, resolveFilename } from "./cjs.ts";
import type { CjsParent } from "./cjs.ts";
import { ResolutionError } from "./errors.ts";
import type { ResolutionFailure } from "./errors.ts";
import {
  isRelativeSpecifier,
  moduleResolve,
  packageResolve,
  parsePackageName,
  shouldBeTreatedAsRelativeOrAbsolutePath
} from "./esm.ts";
import type { Conditions } from "./esm.ts";
import { getPackageScopeConfig, readPackageJson } from "./package-json.ts";
import type { PackageConfig, PackageJsonCache } from "./package-json.ts";
import type { RealpathCache } from "./realpath.ts";
import type { BuiltinNames, ResolverState } from "./state.ts";

export type ResolveMode = "import" | "require";

export type ResolveRequest = {
  readonly specifier: string;
  /** The importing module's filename, or undefined for an entry point (resolved against `cwd`). */
  readonly parent: string | undefined;
  readonly mode: ResolveMode;
};

export type Resolution =
  | { readonly kind: "builtin"; readonly name: string }
  | { readonly kind: "file"; readonly path: string; readonly search: string; readonly hash: string }
  /** `data:` and other non-file URLs an `import` may name; loading decides whether they are supported. */
  | { readonly kind: "url"; readonly url: string };

export type ResolveOutcome =
  | { readonly ok: true; readonly resolution: Resolution }
  | { readonly ok: false; readonly failure: ResolutionFailure };

/**
 * A filesystem change the resolver must hear about. `content` is a write to an existing file;
 * `entries` is anything that changes which paths exist or where they point (create, unlink,
 * rename, symlink, mkdir, rmdir). The resolver does not watch the filesystem, so writers call this directly.
 */
export type FsChange = { readonly kind: "content" | "entries"; readonly path: string };

export type ResolverOptions = {
  readonly builtins?: BuiltinNames;
  /** Conditions for each mode before user conditions; defaults to Node 24's set without `node-addons`. */
  readonly conditions?: { readonly import: readonly string[]; readonly require: readonly string[] };
  readonly userConditions?: readonly string[];
  /** null turns substitution off; the default is the built-in table. */
  readonly substitutions?: SubstitutionTable | null;
  /** Directory an entry point's relative specifier resolves against. */
  readonly cwd?: string;
  /** CommonJS global folders (`NODE_PATH`, `~/.node_modules`); none by default. */
  readonly globalPaths?: readonly string[];
};

/** Node 24 adds `node-addons` unless `--no-addons`; no native addon can load here, so it is left out. */
export const DEFAULT_CONDITIONS = {
  import: ["node", "import", "module-sync"],
  require: ["require", "node", "module-sync"]
} as const;

export const NODE_BUILTIN_NAMES: BuiltinNames = {
  withoutScheme: new Set(NODE_BUILTINS.withoutScheme),
  schemeOnly: new Set(NODE_BUILTINS.schemeOnly)
};

export function defaultSubstitutionTable(): SubstitutionTable {
  return parseSubstitutionTable(DEFAULT_SUBSTITUTIONS, (range) => parseRange(range) !== null);
}

export type ResolverStats = { resolves: number; cacheHits: number; fsRequests: number };

type SubstitutionPlan = {
  readonly entry: Substitution;
  readonly replacement: string;
  readonly originalVersion: string | undefined;
};

function relativePosixPath(from: string, to: string): string {
  const fromParts = from.split("/").filter((part) => part !== "");
  const toParts = to.split("/").filter((part) => part !== "");
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common += 1;
  return [...fromParts.slice(common).map(() => ".."), ...toParts.slice(common)].join("/");
}

function isBareSpecifier(specifier: string): boolean {
  return specifier !== "" && specifier[0] !== "/" && specifier[0] !== ".";
}

/**
 * Node's ESM and CommonJS resolution over a filesystem it reaches only through effects, with
 * caches for stats, realpaths, package.json files and whole resolutions. One instance per
 * condition set. Results stay valid until `invalidate` reports a change.
 */
export class Resolver {
  readonly stats: ResolverStats = { resolves: 0, cacheHits: 0, fsRequests: 0 };
  readonly #builtins: BuiltinNames;
  readonly #importConditions: Conditions;
  readonly #requireConditions: Conditions;
  readonly #table: SubstitutionTable | null;
  readonly #cwd: string;
  readonly #globalPaths: readonly string[];
  readonly #packageJson: PackageJsonCache = new Map();
  readonly #realpaths: RealpathCache = new Map();
  readonly #stats = new Map<string, EntryKind | null>();
  readonly #results = new Map<string, ResolveOutcome>();
  #generation = 0;

  constructor(options: ResolverOptions = {}) {
    this.#builtins = options.builtins ?? NODE_BUILTIN_NAMES;
    const conditions = options.conditions ?? DEFAULT_CONDITIONS;
    const user = options.userConditions ?? [];
    this.#importConditions = new Set([...conditions.import, ...user]);
    this.#requireConditions = new Set([...conditions.require, ...user]);
    this.#table = options.substitutions === undefined ? defaultSubstitutionTable() : options.substitutions;
    this.#cwd = options.cwd ?? "/";
    this.#globalPaths = options.globalPaths ?? [];
  }

  /** Bumps whenever a change may alter some resolution; a cache keyed by it stays coherent. */
  get generation(): number {
    return this.#generation;
  }

  get substitutions(): SubstitutionTable | null {
    return this.#table;
  }

  invalidate(change: FsChange): void {
    const isPackageJson = change.path.endsWith("/package.json");
    if (change.kind === "content" && !isPackageJson) return;
    this.#generation += 1;
    this.#results.clear();
    if (change.kind === "content") {
      this.#packageJson.delete(change.path);
      return;
    }
    this.#stats.clear();
    this.#realpaths.clear();
    const prefix = change.path.endsWith("/") ? change.path : `${change.path}/`;
    for (const key of this.#packageJson.keys())
      if (key === change.path || key.startsWith(prefix)) this.#packageJson.delete(key);
  }

  resolveSync(request: ResolveRequest, fs: SyncFs): ResolveOutcome {
    const counter: FsCounter = { requests: 0 };
    try {
      return runSync(this.resolve(request), fs, counter);
    } finally {
      this.stats.fsRequests += counter.requests;
    }
  }

  async resolveAsync(request: ResolveRequest, fs: AsyncFs): Promise<ResolveOutcome> {
    const counter: FsCounter = { requests: 0 };
    try {
      return await runAsync(this.resolve(request), fs, counter);
    } finally {
      this.stats.fsRequests += counter.requests;
    }
  }

  *resolve(request: ResolveRequest): Effect<ResolveOutcome> {
    this.stats.resolves += 1;
    const key = `${request.mode}\0${request.parent ?? ""}\0${request.specifier}`;
    const cached = this.#results.get(key);
    if (cached !== undefined) {
      this.stats.cacheHits += 1;
      return cached;
    }
    const generation = this.#generation;
    let outcome: ResolveOutcome;
    try {
      const resolution =
        request.mode === "import"
          ? yield* this.#resolveImport(request.specifier, request.parent)
          : yield* this.#resolveRequire(request.specifier, request.parent);
      outcome = { ok: true, resolution };
    } catch (error) {
      if (!(error instanceof ResolutionError)) throw error;
      outcome = { ok: false, failure: error.failure };
    }
    // An async resolution can straddle an invalidation; its answer is not cached then.
    if (generation === this.#generation) this.#results.set(key, outcome);
    return outcome;
  }

  /** The package.json scope a file belongs to, through the same cache the resolver uses. */
  *packageScope(path: string): Effect<PackageConfig | null> {
    const scope = yield* getPackageScopeConfig(this.#packageJson, pathToFileUrl(path));
    return scope.exists ? scope.config : null;
  }

  #state(substituting = true): ResolverState {
    return {
      packageJson: this.#packageJson,
      realpaths: this.#realpaths,
      builtins: this.#builtins,
      stat: (path) => this.#stat(path),
      requirableBuiltin: (request) => this.#requirableBuiltin(request),
      substitute: (specifier, base) => (substituting ? this.#substitute(specifier, base) : none()),
      substituteRequire: (request, parent, conditions) =>
        substituting ? this.#substituteRequire(request, parent, conditions) : none()
    };
  }

  *#stat(path: string): Effect<EntryKind | null> {
    const cached = this.#stats.get(path);
    if (cached !== undefined) return cached;
    const kind = yield* stat(path);
    this.#stats.set(path, kind);
    return kind;
  }

  #requirableBuiltin(request: string): string | undefined {
    if (request.startsWith("node:")) {
      const name = request.slice(5);
      return this.#builtins.withoutScheme.has(name) || this.#builtins.schemeOnly.has(name) ? name : undefined;
    }
    return this.#builtins.withoutScheme.has(request) ? request : undefined;
  }

  *#resolveImport(specifier: string, parent: string | undefined): Effect<Resolution> {
    const parentUrl = parent === undefined ? pathToFileUrl(`${this.#cwd.replace(/\/$/, "")}/`) : pathToFileUrl(parent);
    const parsed = shouldBeTreatedAsRelativeOrAbsolutePath(specifier)
      ? URL.parse(specifier, parentUrl)
      : URL.parse(specifier);
    if (parsed !== null) {
      if (parsed.protocol === "data:") return { kind: "url", url: parsed.href };
      if (parsed.protocol === "node:") return { kind: "builtin", name: specifier.slice(5) };
    }
    let url: URL;
    try {
      url = yield* moduleResolve(this.#state(), specifier, parentUrl, this.#importConditions);
    } catch (error) {
      if (
        error instanceof ResolutionError &&
        (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "ERR_UNSUPPORTED_DIR_IMPORT")
      ) {
        const hint = yield* this.#commonJsHint(
          specifier.startsWith("file://") ? fileUrlToPath(specifier) : specifier,
          parentUrl
        );
        if (hint !== undefined)
          throw new ResolutionError({
            ...error.failure,
            message: `${error.failure.message}\nDid you mean to import ${JSON.stringify(hint)}?`
          });
      }
      throw error;
    }
    if (url.protocol === "node:") return { kind: "builtin", name: url.pathname };
    if (url.protocol !== "file:") return { kind: "url", url: url.href };
    return { kind: "file", path: fileUrlToPath(url), search: url.search, hash: url.hash };
  }

  /** `decorateErrorWithCommonJSHints`: what `require` would have found, phrased as an import specifier. */
  *#commonJsHint(specifier: string, parentUrl: URL): Effect<string | undefined> {
    if (parentUrl.protocol !== "file:") return undefined;
    const parent = fileUrlToPath(parentUrl);
    let found: string;
    try {
      // Node's temporary module has paths but no filename, so a relative hint resolves against the cwd.
      const result = yield* resolveFilename(
        this.#state(),
        specifier,
        { filename: undefined, paths: nodeModulePaths(dirname(parent)), cwd: this.#cwd },
        this.#requireConditions,
        this.#globalPaths
      );
      if (result.kind !== "file") return undefined;
      found = result.path;
    } catch (error) {
      if (error instanceof ResolutionError) return undefined;
      throw error;
    }
    if (isRelativeSpecifier(specifier)) {
      const parentHref = parentUrl.href;
      found = relativePosixPath(
        parentHref.slice("file://".length, parentHref.lastIndexOf("/")),
        pathToFileUrl(found).pathname
      );
      if (!found.startsWith("../")) found = `./${found}`;
    } else if (isBareSpecifier(specifier)) {
      const slash = specifier.indexOf("/");
      const pkg = slash === -1 ? specifier : specifier.slice(0, slash);
      const needle = `/node_modules/${pkg}/`;
      const at = found.lastIndexOf(needle);
      found =
        at === -1
          ? pathToFileUrl(found).href
          : `${pkg}/${found
              .slice(at + needle.length)
              .split("/")
              .map(encodeURIComponent)
              .join("/")}`;
    }
    return found !== specifier ? found : undefined;
  }

  *#resolveRequire(request: string, parent: string | undefined): Effect<Resolution> {
    const parentInfo: CjsParent = { filename: parent, cwd: this.#cwd };
    const result = yield* resolveFilename(
      this.#state(),
      request,
      parentInfo,
      this.#requireConditions,
      this.#globalPaths
    );
    return result.kind === "builtin" ? result : { kind: "file", path: result.path, search: "", hash: "" };
  }

  /** Finds `name` installed for a module in `fromDir`, the way the node_modules walk would. */
  *#installed(name: string, fromDir: string): Effect<PackageConfig | null> {
    for (let dir = fromDir; ; dir = dirname(dir)) {
      if ((yield* this.#stat(`${dir === "/" ? "" : dir}/node_modules/${name}`)) === "directory") {
        return yield* readPackageJson(this.#packageJson, `${dir === "/" ? "" : dir}/node_modules/${name}/package.json`);
      }
      if (dir === "/") return null;
    }
  }

  *#plan(specifier: string, parentPath: string): Effect<SubstitutionPlan | undefined> {
    const table = this.#table;
    if (table === null || !isBareSpecifier(specifier) || specifier[0] === "#" || URL.canParse(specifier))
      return undefined;
    let name: string;
    let subpath: string;
    try {
      ({ packageName: name, packageSubpath: subpath } = parsePackageName(specifier, undefined));
    } catch {
      return undefined;
    }
    const entry = table.get(name);
    if (entry === undefined) return undefined;
    const scope = yield* this.packageScope(parentPath);
    if (scope !== null && (scope.name === entry.package || scope.name === entry.replacement.package)) return undefined;
    const original = yield* this.#installed(name, dirname(parentPath));
    // An npm alias (`"esbuild": "npm:esbuild-wasm@..."`, often through `overrides`) installed the replacement under the original's name.
    if (original?.name === entry.replacement.package) return undefined;
    const originalVersion = original?.version;
    const range = parseRange(entry.versions);
    if (originalVersion !== undefined && range !== null && !satisfies(originalVersion, range)) return undefined;
    return { entry, replacement: entry.replacement.package + subpath.slice(1), originalVersion };
  }

  /** The file the replacement resolves from: the importer, or a module beside the environment's `from` directory. */
  #replacementParent(plan: SubstitutionPlan, parentPath: string): string {
    const from = plan.entry.replacement.from;
    return from === undefined ? parentPath : `${dirname(from)}/.vk-substitute.js`;
  }

  /** Throws when the replacement is missing or the wrong version; the message carries the install command. */
  *#checkReplacement(plan: SubstitutionPlan, parentPath: string, error: ResolutionError | undefined): Effect<void> {
    const { entry, originalVersion } = plan;
    const wanted = entry.replacement.versions === "=" ? originalVersion : entry.replacement.versions;
    const installed = yield* this.#installed(
      entry.replacement.package,
      dirname(this.#replacementParent(plan, parentPath))
    );
    const install = `npm install ${entry.replacement.package}${wanted === undefined || wanted === "*" ? "" : `@${wanted}`}`;
    const why = `"${entry.package}" is replaced by "${entry.replacement.package}" in the browser kernel: ${entry.reason}`;
    if (installed === null) {
      const missing =
        entry.replacement.from === undefined
          ? `${entry.replacement.package} is not installed. Install it with: ${install}`
          : `${entry.replacement.package} is not in ${entry.replacement.from}, where the environment is configured to provide it.`;
      throw new ResolutionError({
        code: "ERR_VK_SUBSTITUTE_NOT_INSTALLED",
        errorClass: "Error",
        message: `${why}\n${missing}`
      });
    }
    const range = wanted === undefined ? null : parseRange(wanted);
    if (installed.version !== undefined && range !== null && !satisfies(installed.version, range)) {
      throw new ResolutionError({
        code: "ERR_VK_SUBSTITUTE_NOT_INSTALLED",
        errorClass: "Error",
        message: `${why}\n${entry.replacement.package}@${installed.version} is installed but ${wanted} is required. Install it with: ${install}`
      });
    }
    if (error !== undefined) throw error;
  }

  *#substitute(specifier: string, base: URL): Effect<URL | undefined> {
    if (base.protocol !== "file:") return undefined;
    const parentPath = fileUrlToPath(base);
    const plan = yield* this.#plan(specifier, parentPath);
    if (plan === undefined) return undefined;
    let resolved: URL;
    try {
      resolved = yield* packageResolve(
        this.#state(false),
        plan.replacement,
        pathToFileUrl(this.#replacementParent(plan, parentPath)),
        this.#importConditions
      );
    } catch (error) {
      if (!(error instanceof ResolutionError)) throw error;
      yield* this.#checkReplacement(plan, parentPath, error);
      throw error;
    }
    yield* this.#checkReplacement(plan, parentPath, undefined);
    return resolved;
  }

  *#substituteRequire(request: string, parent: CjsParent, conditions: Conditions): Effect<string | undefined> {
    if (parent.filename === undefined) return undefined;
    const plan = yield* this.#plan(request, parent.filename);
    if (plan === undefined) return undefined;
    let result;
    try {
      result = yield* resolveFilename(
        this.#state(false),
        plan.replacement,
        { ...parent, filename: this.#replacementParent(plan, parent.filename) },
        conditions,
        this.#globalPaths
      );
    } catch (error) {
      if (!(error instanceof ResolutionError)) throw error;
      yield* this.#checkReplacement(plan, parent.filename, error);
      throw error;
    }
    yield* this.#checkReplacement(plan, parent.filename, undefined);
    return result.kind === "file" ? result.path : undefined;
  }

  get stateCacheSizes(): {
    readonly results: number;
    readonly stats: number;
    readonly realpaths: number;
    readonly packageJson: number;
  } {
    return {
      results: this.#results.size,
      stats: this.#stats.size,
      realpaths: this.#realpaths.size,
      packageJson: this.#packageJson.size
    };
  }
}

function* none(): Effect<undefined> {
  return undefined;
}
